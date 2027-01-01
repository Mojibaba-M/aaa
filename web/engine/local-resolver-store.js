const STORE_NAME = 'state';

const META_KEY = 'local-resolver-meta';
const SOLUTION_KEY = 'local-resolver-solution';
const CHUNK_PREFIX = 'local-resolver-chunk-';

const FORMAT_VERSION = 2;
const RESOLVER_STATE_VERSION = 1;
const DEFAULT_CHUNK_SIZE = 500;

function validateFingerprint(fingerprint) {
  if (
    typeof fingerprint !== 'string' ||
    fingerprint.length === 0 ||
    fingerprint.length > 512
  ) {
    throw new TypeError('Invalid Resolver fingerprint');
  }
}

function validateCounter(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`Invalid ${name}`);
  }
}

function validateRecord(rec) {
  if (!rec || typeof rec !== 'object') {
    throw new TypeError('Invalid DP record');
  }

  if (
    typeof rec.x !== 'string' ||
    !/^[0-9a-f]{64}$/.test(rec.x)
  ) {
    throw new TypeError('Invalid DP x');
  }

  if (rec.yParity !== 0 && rec.yParity !== 1) {
    throw new TypeError('Invalid DP yParity');
  }

  if (!Number.isSafeInteger(rec.herdId) || rec.herdId < 0) {
    throw new TypeError('Invalid DP herdId');
  }

  if (typeof rec.tame !== 'boolean') {
    throw new TypeError('Invalid DP tame');
  }

  if (!Number.isSafeInteger(rec.index) || rec.index < 0) {
    throw new TypeError('Invalid DP index');
  }

  if (
    typeof rec.dist !== 'string' ||
    !/^\d+$/.test(rec.dist)
  ) {
    throw new TypeError('Invalid DP distance');
  }
}

function validateState(state) {
  if (!state || typeof state !== 'object') {
    throw new TypeError('Resolver state is required');
  }

  if (state.version !== RESOLVER_STATE_VERSION) {
    throw new Error(
      `Unsupported Resolver state version: ${state.version}`
    );
  }

  if (!Array.isArray(state.records)) {
    throw new TypeError('Resolver records must be an array');
  }

  for (const rec of state.records) {
    validateRecord(rec);
  }

  if (state.solution !== null) {
    if (
      typeof state.solution !== 'string' ||
      !/^\d+$/.test(state.solution)
    ) {
      throw new TypeError('Invalid Resolver solution');
    }
  }

  validateCounter(state.recordCount, 'recordCount');
  validateCounter(state.collisionChecks, 'collisionChecks');

  if (state.recordCount !== state.records.length) {
    throw new Error('Resolver record count mismatch');
  }
}

function validateDelta(delta) {
  if (!delta || typeof delta !== 'object') {
    throw new TypeError('Resolver delta is required');
  }

  if (delta.version !== RESOLVER_STATE_VERSION) {
    throw new Error(
      `Unsupported Resolver delta version: ${delta.version}`
    );
  }

  if (!Array.isArray(delta.records)) {
    throw new TypeError('Resolver delta records must be an array');
  }

  validateCounter(delta.fromRecordCount, 'fromRecordCount');
  validateCounter(delta.recordCount, 'recordCount');
  validateCounter(delta.collisionChecks, 'collisionChecks');

  if (delta.recordCount < delta.fromRecordCount) {
    throw new Error('Resolver delta record count moved backwards');
  }

  if (
    delta.records.length !==
    delta.recordCount - delta.fromRecordCount
  ) {
    throw new Error('Resolver delta record count mismatch');
  }

  for (const rec of delta.records) {
    validateRecord(rec);
  }

  if (delta.solution !== null) {
    if (
      typeof delta.solution !== 'string' ||
      !/^\d+$/.test(delta.solution)
    ) {
      throw new TypeError('Invalid Resolver delta solution');
    }
  }
}

function validateMeta(meta) {
  if (!meta || typeof meta !== 'object') return false;

  if (meta.formatVersion !== FORMAT_VERSION) return false;
  if (typeof meta.fingerprint !== 'string' || !meta.fingerprint) return false;
  if (typeof meta.generation !== 'string' || !meta.generation) return false;

  if (!Number.isSafeInteger(meta.chunkSize) || meta.chunkSize <= 0) {
    return false;
  }

  if (!Number.isSafeInteger(meta.recordCount) || meta.recordCount < 0) {
    return false;
  }

  if (!Number.isSafeInteger(meta.chunkCount) || meta.chunkCount < 0) {
    return false;
  }

  if (!Number.isSafeInteger(meta.collisionChecks) || meta.collisionChecks < 0) {
    return false;
  }

  if (typeof meta.hasSolution !== 'boolean') return false;

  return meta.chunkCount === Math.ceil(
    meta.recordCount / meta.chunkSize
  );
}


function chunkKey(index) {
  return CHUNK_PREFIX + String(index).padStart(8, '0');
}



function makeChunks(records, chunkSize, startIndex = 0) {
  const chunks = [];

  for (let i = 0; i < records.length; i += chunkSize) {
    chunks.push({
      index: startIndex + chunks.length,
      records: records.slice(i, i + chunkSize)
    });
  }

  return chunks;
}



function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(
      request.error || new Error('IndexedDB request failed')
    );
  });
}

function transactionResult(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(
      tx.error || new Error('IndexedDB transaction aborted')
    );
    tx.onerror = () => reject(
      tx.error || new Error('IndexedDB transaction failed')
    );
  });
}

function abortTransaction(tx, message) {
  try {
    tx.abort();
  } catch {
    // The transaction may already have aborted.
  }

  throw new Error(message);
}

function verifySolutionValue(solution, verifySolution) {
  if (solution === null) return true;

  if (typeof verifySolution !== 'function') {
    throw new TypeError(
      'A solution verifier is required when a solution exists'
    );
  }

  let verified = false;

  try {
    verified = verifySolution(BigInt(solution)) === true;
  } catch {
    verified = false;
  }

  if (!verified) {
    throw new Error(
      'Resolver solution failed cryptographic verification'
    );
  }

  return true;
}

function sameRecord(a, b) {
  return a.x === b.x &&
    a.yParity === b.yParity &&
    a.herdId === b.herdId &&
    a.tame === b.tame &&
    a.index === b.index &&
    a.dist === b.dist;
}

async function calculateChunkChecksum(records) {
  if (!Array.isArray(records)) {
    throw new TypeError('Invalid records for checksum');
  }

  if (!globalThis.crypto?.subtle) {
    throw new Error('WebCrypto SHA-256 is unavailable');
  }

  const canonical = JSON.stringify(records);
  const encoded = new TextEncoder().encode(canonical);

  const digest = await crypto.subtle.digest(
    'SHA-256',
    encoded
  );

  return Array.from(new Uint8Array(digest))
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('');
}

async function verifyChunkChecksum(chunk) {
  if (
    !chunk ||
    typeof chunk.checksum !== 'string' ||
    !/^[0-9a-f]{64}$/.test(chunk.checksum)
  ) {
    throw new Error('Missing or invalid Resolver chunk checksum');
  }

  const actual = await calculateChunkChecksum(chunk.records);

  if (actual !== chunk.checksum) {
    throw new Error(
      `Resolver chunk checksum mismatch: ${chunk.index}`
    );
  }

  return true;
}


function validateChunk(chunk, expectedIndex, expectedGeneration) {
  if (
    !chunk ||
    chunk.index !== expectedIndex ||
    chunk.generation !== expectedGeneration ||
    !Array.isArray(chunk.records)
  ) {
    throw new Error(`Invalid Resolver chunk ${expectedIndex}`);
  }

  for (const rec of chunk.records) {
    validateRecord(rec);
  }
}

export async function saveResolverState(
  db,
  {
    fingerprint,
    state,
    verifySolution,
    chunkSize = DEFAULT_CHUNK_SIZE
  }
) {
  if (!db) {
    throw new TypeError('IndexedDB connection is required');
  }

  validateFingerprint(fingerprint);
  validateState(state);

  if (
    !Number.isSafeInteger(chunkSize) ||
    chunkSize <= 0 ||
    chunkSize > 5000
  ) {
    throw new RangeError('Invalid Resolver chunkSize');
  }

    verifySolutionValue(state.solution, verifySolution);

  const preparedChunks = makeChunks(
    state.records,
    chunkSize,
    0
  );

  const preparedChecksums = await Promise.all(
    preparedChunks.map((chunk) =>
      calculateChunkChecksum(chunk.records)
    )
  );

  const tx = db.transaction(STORE_NAME, 'readwrite');
  const done = transactionResult(tx).then(
  () => ({ ok: true }),
  (error) => ({ ok: false, error })
  );
  const store = tx.objectStore(STORE_NAME);

  
  const operation = new Promise((resolve, reject) => {
    let settled = false;

    const fail = (message) => {
      if (settled) return;
      settled = true;

      try {
        tx.abort();
      } catch {
        // Ignore an already completed transaction.
      }

      reject(new Error(message));
    };

    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const metaRequest = store.get(META_KEY);

    metaRequest.onerror = () => fail('Could not read Resolver metadata');

    metaRequest.onsuccess = () => {
      const oldMeta = metaRequest.result;

      if (oldMeta !== undefined && !validateMeta(oldMeta)) {
        fail('Existing Resolver metadata is invalid or unsupported');
        return;
      }

      if (oldMeta && oldMeta.fingerprint !== fingerprint) {
        fail('Resolver fingerprint mismatch; refusing to overwrite state');
        return;
      }

      if (oldMeta && oldMeta.chunkSize !== chunkSize) {
        fail('Resolver chunk size changed; refusing incremental save');
        return;
      }

      if (oldMeta && state.records.length < oldMeta.recordCount) {
        fail('Resolver record history cannot shrink');
        return;
      }

      const solutionRequest = store.get(SOLUTION_KEY);

      solutionRequest.onerror = () => {
        fail('Could not read saved Resolver solution');
      };

      solutionRequest.onsuccess = () => {
        const oldSolution = solutionRequest.result;

        if (oldMeta?.hasSolution) {
          if (
            !oldSolution ||
            oldSolution.fingerprint !== fingerprint ||
            oldSolution.generation !== oldMeta.generation ||
            typeof oldSolution.key !== 'string' ||
            !/^\d+$/.test(oldSolution.key)
          ) {
            fail('Previously saved Resolver solution is missing or corrupt');
            return;
          }

          if (state.solution === null) {
            fail('A verified Resolver solution cannot be cleared');
            return;
          }

          if (oldSolution.key !== state.solution) {
            fail('A verified Resolver solution cannot be replaced');
            return;
          }

          try {
            verifySolutionValue(oldSolution.key, verifySolution);
          } catch (error) {
            fail(error.message);
            return;
          }
        } else if (oldSolution !== undefined) {
          fail('Unexpected Resolver solution record found');
          return;
        }

        const generation = oldMeta
          ? oldMeta.generation
          : (
              typeof crypto !== 'undefined' &&
              typeof crypto.randomUUID === 'function'
                ? crypto.randomUUID()
                : `${Date.now()}-${Math.random().toString(16).slice(2)}`
            );

        const oldRecordCount = oldMeta ? oldMeta.recordCount : 0;
        const oldChunkCount = oldMeta ? oldMeta.chunkCount : 0;

        
        const writeNewState = (oldRecords = []) => {
          if (oldMeta) {
            if (oldRecords.length !== oldRecordCount) {
              fail('Existing Resolver history is incomplete');
              return;
            }

            for (let i = 0; i < oldRecordCount; i++) {
              if (!sameRecord(state.records[i], oldRecords[i])) {
                fail(`Existing Resolver history changed at record ${i}`);
                return;
              }
            }
          }

         
          
             for (const chunk of preparedChunks) {
              store.put({
              index: chunk.index,
              generation,
              records: chunk.records,
              checksum: preparedChecksums[chunk.index]
            }, chunkKey(chunk.index));
          }


          if (state.solution !== null && !oldMeta?.hasSolution) {
            store.put({
              fingerprint,
              generation,
              key: state.solution
            }, SOLUTION_KEY);
          }

          const chunkCount = Math.ceil(
            state.records.length / chunkSize
          );

          const meta = {
            formatVersion: FORMAT_VERSION,
            fingerprint,
            generation,
            chunkSize,
            chunkCount,
            recordCount: state.records.length,
            collisionChecks: state.collisionChecks,
            hasSolution: state.solution !== null,
            savedAt: Date.now()
          };

          store.put(meta, META_KEY);

          finish({
            saved: true,
            generation,
            recordCount: meta.recordCount,
            chunkCount: meta.chunkCount,
            hasSolution: meta.hasSolution
          });
        };

        if (!oldMeta) {
          const keysRequest = store.getAllKeys();

          keysRequest.onerror = () => {
            fail('Could not inspect old Resolver chunks');
          };

          keysRequest.onsuccess = () => {
            for (const key of keysRequest.result) {
              if (
                typeof key === 'string' &&
                key.startsWith(CHUNK_PREFIX)
              ) {
                store.delete(key);
              }
            }

            writeNewState();
          };

          return;
        }

        if (oldChunkCount === 0) {
          writeNewState([]);
          return;
        }

        const oldChunks = new Array(oldChunkCount);
        let remainingChunks = oldChunkCount;

        for (let i = 0; i < oldChunkCount; i++) {
          const request = store.get(chunkKey(i));

          request.onerror = () => {
            fail(`Could not read previous Resolver chunk ${i}`);
          };

          request.onsuccess = () => {
            if (settled) return;

            const chunk = request.result;

            try {
              validateChunk(chunk, i, generation);

              const expectedLength = Math.min(
                chunkSize,
                oldRecordCount - i * chunkSize
              );

              if (
                expectedLength <= 0 ||
                chunk.records.length !== expectedLength
              ) {
                throw new Error(`Invalid record count in chunk ${i}`);
              }

              oldChunks[i] = chunk.records;
            } catch (error) {
              fail(error.message);
              return;
            }

            remainingChunks--;

            if (remainingChunks === 0) {
              writeNewState(oldChunks.flat());
            }
          };
        }
  
        
      };
    };
  });

  
    let result;

  try {
    result = await operation;
  } catch (error) {
    await done;
    throw error;
  }

  const transactionStatus = await done;

  if (!transactionStatus.ok) {
    throw transactionStatus.error;
  }

  return result;
}


export async function saveResolverDelta(
  db,
  {
    fingerprint,
    delta,
    verifySolution,
    chunkSize = DEFAULT_CHUNK_SIZE
  }
) {
  if (!db) {
    throw new TypeError('IndexedDB connection is required');
  }

  validateFingerprint(fingerprint);
  validateDelta(delta);

  if (
    !Number.isSafeInteger(chunkSize) ||
    chunkSize <= 0 ||
    chunkSize > 5000
  ) {
    throw new RangeError('Invalid Resolver chunkSize');
  }

  verifySolutionValue(delta.solution, verifySolution);

  // Read the current metadata and the existing tail before
  // preparing asynchronous SHA-256 checksums.
  const readTx = db.transaction(STORE_NAME, 'readonly');
  const readDone = transactionResult(readTx);
  const readStore = readTx.objectStore(STORE_NAME);

let snapshot;

try {
  snapshot = await new Promise((resolve, reject) => {

  const metaRequest = readStore.get(META_KEY);

    metaRequest.onerror = () => reject(
      new Error('Could not read Resolver metadata')
    );

    metaRequest.onsuccess = () => {
      const meta = metaRequest.result;

      if (meta !== undefined && !validateMeta(meta)) {
        reject(new Error('Existing Resolver metadata is invalid'));
        return;
      }

      if (meta && meta.fingerprint !== fingerprint) {
        reject(new Error('Resolver fingerprint mismatch'));
        return;
      }

      if (meta && meta.chunkSize !== chunkSize) {
        reject(new Error('Resolver chunk size changed'));
        return;
      }

      const oldCount = meta ? meta.recordCount : 0;
      const oldChunkCount = meta ? meta.chunkCount : 0;

      if (delta.fromRecordCount !== oldCount) {
        reject(new Error(
          `Resolver delta cursor mismatch: expected ${oldCount}, received ${delta.fromRecordCount}`
        ));
        return;
      }

      if (
  delta.records.length === 0 &&
  delta.recordCount !== oldCount
) {
  reject(new Error('Invalid empty Resolver delta'));
  return;
}

      if (delta.recordCount < oldCount) {
        reject(new Error('Resolver record history cannot shrink'));
        return;
      }

      if (
        meta &&
        delta.collisionChecks < meta.collisionChecks
      ) {
        reject(new Error('Resolver collision counter cannot shrink'));
        return;
      }

      const solutionRequest = readStore.get(SOLUTION_KEY);

      solutionRequest.onerror = () => reject(
        new Error('Could not read saved Resolver solution')
      );

      solutionRequest.onsuccess = () => {
        const solution = solutionRequest.result;

        if (meta?.hasSolution) {
          if (
            !solution ||
            solution.fingerprint !== fingerprint ||
            solution.generation !== meta.generation ||
            typeof solution.key !== 'string' ||
            !/^\d+$/.test(solution.key)
          ) {
            reject(new Error('Previously saved Resolver solution is corrupt'));
            return;
          }

          if (delta.solution !== solution.key) {
            reject(new Error('A verified Resolver solution cannot be cleared or replaced'));
            return;
          }

          try {
            verifySolutionValue(solution.key, verifySolution);
          } catch (error) {
            reject(error);
            return;
          }
        } else if (solution !== undefined) {
          reject(new Error('Unexpected Resolver solution record found'));
          return;
        }

        const tailIndex = oldCount > 0 && oldCount % chunkSize !== 0
          ? oldChunkCount - 1
          : -1;

        if (tailIndex < 0) {
          resolve({
            meta,
            solution,
            tail: null
          });
          return;
        }

        const tailRequest = readStore.get(chunkKey(tailIndex));

        tailRequest.onerror = () => reject(
          new Error('Could not read existing Resolver tail chunk')
        );

        tailRequest.onsuccess = async () => {
          try {
            const tail = tailRequest.result;
            validateChunk(tail, tailIndex, meta.generation);

            const expectedLength = oldCount - tailIndex * chunkSize;

            if (tail.records.length !== expectedLength) {
              throw new Error('Existing Resolver tail chunk length mismatch');
            }

            if (tail.checksum !== undefined) {
              await verifyChunkChecksum(tail);
            }

            resolve({
              meta,
              solution,
              tail
            });
          } catch (error) {
            reject(error);
          }
        };
      };
    };
    });

  await readDone;
} catch (error) {
  await readDone.catch(() => {});
  throw error;
}

  const oldMeta = snapshot.meta;
  const oldCount = oldMeta ? oldMeta.recordCount : 0;
  const oldChunkCount = oldMeta ? oldMeta.chunkCount : 0;
  const generation = oldMeta
    ? oldMeta.generation
    : (
        typeof crypto !== 'undefined' &&
        typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(16).slice(2)}`
      );

  let tailRecords = null;
  let remainingRecords = delta.records.slice();

  if (snapshot.tail) {
    const available = chunkSize - snapshot.tail.records.length;
    const added = remainingRecords.slice(0, available);

    if (added.length > 0) {
      tailRecords = [
        ...snapshot.tail.records,
        ...added
      ];

      remainingRecords = remainingRecords.slice(added.length);
    }
  }

  const newChunks = makeChunks(
    remainingRecords,
    chunkSize,
    oldChunkCount
  );

  const preparedChecksums = [];

  if (tailRecords) {
    preparedChecksums.push({
      index: oldChunkCount - 1,
      checksum: await calculateChunkChecksum(tailRecords)
    });
  }

  for (const chunk of newChunks) {
    preparedChecksums.push({
      index: chunk.index,
      checksum: await calculateChunkChecksum(chunk.records)
    });
  }

  const checksumByIndex = new Map(
    preparedChecksums.map(item => [item.index, item.checksum])
  );

  const tx = db.transaction(STORE_NAME, 'readwrite');
  const done = transactionResult(tx);
  const store = tx.objectStore(STORE_NAME);

  const operation = new Promise((resolve, reject) => {
    let settled = false;

    const fail = message => {
      if (settled) return;
      settled = true;

      try {
        tx.abort();
      } catch {
        // Ignore an already completed transaction.
      }

      reject(new Error(message));
    };

    const finish = value => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const metaRequest = store.get(META_KEY);

    metaRequest.onerror = () => fail('Could not recheck Resolver metadata');

    metaRequest.onsuccess = () => {
      const currentMeta = metaRequest.result;

     
            if (
        oldMeta
          ? (
              !currentMeta ||
              !validateMeta(currentMeta) ||
              currentMeta.generation !== oldMeta.generation ||
              currentMeta.fingerprint !== fingerprint ||
              currentMeta.chunkSize !== chunkSize ||
              currentMeta.recordCount !== oldCount ||
              currentMeta.chunkCount !== oldChunkCount ||
              currentMeta.collisionChecks !== oldMeta.collisionChecks ||
              currentMeta.hasSolution !== oldMeta.hasSolution
            )
          : currentMeta !== undefined
      ) {

        fail('Resolver changed during delta preparation; retry required');
        return;
      }

      const solutionRequest = store.get(SOLUTION_KEY);

      solutionRequest.onerror = () => fail('Could not recheck Resolver solution');

      solutionRequest.onsuccess = () => {
        const currentSolution = solutionRequest.result;

        if (
          oldMeta?.hasSolution &&
          (
            !currentSolution ||
            currentSolution.key !== snapshot.solution.key ||
            currentSolution.generation !== oldMeta.generation
          )
        ) {
          fail('Saved Resolver solution changed during delta preparation');
          return;
        }

       
                if (
          !oldMeta?.hasSolution &&
          currentSolution !== undefined
        ) {
          fail('Unexpected Resolver solution record found');
          return;
        }


        const write = () => {
          if (tailRecords) {
            store.put({
              index: oldChunkCount - 1,
              generation,
              records: tailRecords,
              checksum: checksumByIndex.get(oldChunkCount - 1)
            }, chunkKey(oldChunkCount - 1));
          }

          for (const chunk of newChunks) {
            store.put({
              index: chunk.index,
              generation,
              records: chunk.records,
              checksum: checksumByIndex.get(chunk.index)
            }, chunkKey(chunk.index));
          }

          if (delta.solution !== null && !oldMeta?.hasSolution) {
            store.put({
              fingerprint,
              generation,
              key: delta.solution
            }, SOLUTION_KEY);
          }

          const chunkCount = Math.ceil(
            delta.recordCount / chunkSize
          );

          const meta = {
            formatVersion: FORMAT_VERSION,
            fingerprint,
            generation,
            chunkSize,
            chunkCount,
            recordCount: delta.recordCount,
            collisionChecks: delta.collisionChecks,
            hasSolution: delta.solution !== null,
            savedAt: Date.now()
          };

          store.put(meta, META_KEY);

          finish({
            saved: true,
            generation,
            recordCount: meta.recordCount,
            chunkCount: meta.chunkCount,
            hasSolution: meta.hasSolution
          });
        };

        if (!snapshot.tail) {
          write();
          return;
        }

        const tailRequest = store.get(
          chunkKey(oldChunkCount - 1)
        );

        tailRequest.onerror = () => fail('Could not recheck Resolver tail chunk');

        tailRequest.onsuccess = () => {
          const currentTail = tailRequest.result;
          const previousTail = snapshot.tail;

          try {
            validateChunk(
              currentTail,
              oldChunkCount - 1,
              generation
            );

            if (
              currentTail.records.length !== previousTail.records.length ||
              currentTail.checksum !== previousTail.checksum
            ) {
              throw new Error('Resolver tail changed during delta preparation');
            }

            for (let i = 0; i < previousTail.records.length; i++) {
              if (!sameRecord(
                currentTail.records[i],
                previousTail.records[i]
              )) {
                throw new Error('Resolver tail history changed');
              }
            }

            write();
          } catch (error) {
            fail(error.message);
          }
        };
      };
    };
  });

  let result;

  try {
    result = await operation;
  } catch (error) {
    await done.catch(() => {});
    throw error;
  }

  await done;
  return result;
}


export async function loadResolverState(
  db,
  {
    fingerprint,
    verifySolution
  }
) {
  if (!db) {
    throw new TypeError('IndexedDB connection is required');
  }

  validateFingerprint(fingerprint);

  const tx = db.transaction(STORE_NAME, 'readonly');
  const done = transactionResult(tx);
  const store = tx.objectStore(STORE_NAME);

  const resultPromise = new Promise((resolve, reject) => {
    const metaRequest = store.get(META_KEY);

    metaRequest.onerror = () => reject(
      new Error('Could not read Resolver metadata')
    );

    metaRequest.onsuccess = () => {
      const meta = metaRequest.result;

      if (meta === undefined) {
        resolve({ status: 'empty' });
        return;
      }

      if (!validateMeta(meta)) {
        resolve({
          status: 'corrupt',
          reason: 'Invalid or unsupported Resolver metadata'
        });
        return;
      }

      if (meta.fingerprint !== fingerprint) {
        resolve({
          status: 'incompatible',
          reason: 'Resolver fingerprint mismatch'
        });
        return;
      }

      const solutionRequest = store.get(SOLUTION_KEY);

      solutionRequest.onerror = () => reject(
        new Error('Could not read Resolver solution')
      );

      solutionRequest.onsuccess = () => {
        const solutionRecord = solutionRequest.result;
        const chunkRequests = [];

        for (let i = 0; i < meta.chunkCount; i++) {
          chunkRequests.push(
            store.get(chunkKey(i))
          );
        }

        
        Promise.all(chunkRequests.map(requestResult))
  .then(async (chunks) => {
    try {
      const records = [];

      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];

        validateChunk(chunk, i, meta.generation);

        // Legacy version-2 chunks may not contain a checksum.
        // New chunks containing a checksum must pass SHA-256 verification.
        if (chunk.checksum !== undefined) {
          await verifyChunkChecksum(chunk);
        }

        records.push(...chunk.records);
      }

              if (records.length !== meta.recordCount) {
                throw new Error('Resolver record count mismatch');
              }

              if (meta.hasSolution) {
                if (
                  !solutionRecord ||
                  solutionRecord.fingerprint !== fingerprint ||
                  solutionRecord.generation !== meta.generation ||
                  typeof solutionRecord.key !== 'string' ||
                  !/^\d+$/.test(solutionRecord.key)
                ) {
                  throw new Error('Saved Resolver solution is missing or corrupt');
                }

                verifySolutionValue(
                  solutionRecord.key,
                  verifySolution
                );
              } else if (solutionRecord !== undefined) {
                throw new Error('Unexpected Resolver solution record');
              }

              resolve({
                status: 'restored',
                state: {
                  version: RESOLVER_STATE_VERSION,
                  records,
                  solution: meta.hasSolution
                    ? solutionRecord.key
                    : null,
                  recordCount: meta.recordCount,
                  collisionChecks: meta.collisionChecks
                },
                meta
              });
            } catch (error) {
              resolve({
                status: 'corrupt',
                reason: error.message
              });
            }
          })
          .catch((error) => {
            resolve({
              status: 'corrupt',
              reason: error.message
            });
          });
      };
    };
  });


    try {
    const result = await resultPromise;
    await done;
    return result;
  } catch (error) {
    await done.catch(() => {});
    throw error;
  }
}

export async function clearResolverState(db) {
  if (!db) {
    throw new TypeError('IndexedDB connection is required');
  }

  const tx = db.transaction(STORE_NAME, 'readwrite');
  const done = transactionResult(tx);
  const store = tx.objectStore(STORE_NAME);

  const operation = new Promise((resolve, reject) => {
    const request = store.getAllKeys();

    request.onerror = () => {
      reject(new Error('Could not read Resolver storage keys'));
    };

    request.onsuccess = () => {
      try {
        for (const key of request.result) {
          if (
            key === META_KEY ||
            key === SOLUTION_KEY ||
            (
              typeof key === 'string' &&
              key.startsWith(CHUNK_PREFIX)
            )
          ) {
            store.delete(key);
          }
        }

        resolve({ cleared: true });
      } catch (error) {
        reject(error);
      }
    };
  });

  try {
    await operation;
    await done;
    return { cleared: true };
  } catch (error) {
    try {
      tx.abort();
    } catch {
      // Transaction may already be finished.
    }

    await done.catch(() => {});
    throw error;
  }
}
