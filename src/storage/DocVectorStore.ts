/**
 * Cross-platform incremental document vector cache backed by IndexedDB,
 * with automatic graceful fallback to in-memory storage (e.g. tests or restricted WebViews).
 *
 * Keyed by docId, validated against (updatedHash + modelFingerprint) so unchanged documents
 * incur zero redundant Embedding API calls.
 */

import type { DocVectorRecord } from "../domain/types"

const DB_NAME = "roaming-mode-incremental-reading-vectors"
const DB_VERSION = 1
const STORE_NAME = "doc_vectors"

interface SerializedDocVectorRecord {
  docId: string
  updatedHash: string
  modelFingerprint: string
  title: string
  box: string
  path: string
  sampleText: string
  charCount: number
  vector: number[]
  aiSummary?: string
  cachedAt: string
}

const serializeRecord = (record: DocVectorRecord): SerializedDocVectorRecord => ({
  docId: record.docId,
  updatedHash: record.updatedHash,
  modelFingerprint: record.modelFingerprint,
  title: record.title,
  box: record.box,
  path: record.path,
  sampleText: record.sampleText,
  charCount: record.charCount,
  vector: Array.from(record.vector),
  aiSummary: record.aiSummary,
  cachedAt: record.cachedAt,
})

const deserializeRecord = (raw: SerializedDocVectorRecord): DocVectorRecord => ({
  docId: raw.docId,
  updatedHash: raw.updatedHash || "",
  modelFingerprint: raw.modelFingerprint || "",
  title: raw.title || "",
  box: raw.box || "",
  path: raw.path || "",
  sampleText: raw.sampleText || "",
  charCount: Number(raw.charCount) || 0,
  vector: Float32Array.from(raw.vector || []),
  aiSummary: raw.aiSummary,
  cachedAt: raw.cachedAt || "",
})

export const isVectorRecordFresh = (
  record: DocVectorRecord | undefined,
  updatedHash: string,
  modelFingerprint: string
): record is DocVectorRecord => {
  if (!record || !record.vector || record.vector.length === 0) {
    return false
  }
  return record.updatedHash === updatedHash && record.modelFingerprint === modelFingerprint
}

export class DocVectorStore {
  private memoryStore = new Map<string, DocVectorRecord>()
  private dbPromise: Promise<IDBDatabase | null> | null = null
  private forceMemory: boolean
  private dbName: string

  constructor(options: { forceMemory?: boolean; dbName?: string } = {}) {
    this.forceMemory = options.forceMemory === true
    this.dbName = options.dbName || DB_NAME
  }

  private async getDb(): Promise<IDBDatabase | null> {
    if (this.forceMemory) return null
    if (typeof indexedDB === "undefined") return null

    if (!this.dbPromise) {
      this.dbPromise = new Promise<IDBDatabase | null>((resolve) => {
        try {
          const request = indexedDB.open(this.dbName, DB_VERSION)
          request.onupgradeneeded = () => {
            const db = request.result
            if (!db.objectStoreNames.contains(STORE_NAME)) {
              db.createObjectStore(STORE_NAME, { keyPath: "docId" })
            }
          }
          request.onsuccess = () => resolve(request.result)
          request.onerror = () => resolve(null)
        } catch {
          resolve(null)
        }
      })
    }
    return this.dbPromise
  }

  public async get(docId: string): Promise<DocVectorRecord | undefined> {
    if (!docId) return undefined
    const mem = this.memoryStore.get(docId)
    if (mem) return mem

    const db = await this.getDb()
    if (!db) return undefined

    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readonly")
        const store = tx.objectStore(STORE_NAME)
        const req = store.get(docId)
        req.onsuccess = () => {
          if (req.result) {
            const deserialized = deserializeRecord(req.result)
            this.memoryStore.set(docId, deserialized)
            resolve(deserialized)
          } else {
            resolve(undefined)
          }
        }
        req.onerror = () => resolve(undefined)
      } catch {
        resolve(undefined)
      }
    })
  }

  public async getMany(docIds: string[]): Promise<Map<string, DocVectorRecord>> {
    const result = new Map<string, DocVectorRecord>()
    if (!docIds || docIds.length === 0) return result

    const missingIds: string[] = []
    for (const id of docIds) {
      const mem = this.memoryStore.get(id)
      if (mem) {
        result.set(id, mem)
      } else {
        missingIds.push(id)
      }
    }

    if (missingIds.length === 0) return result

    const db = await this.getDb()
    if (!db) return result

    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readonly")
        const store = tx.objectStore(STORE_NAME)
        let pending = missingIds.length

        for (const id of missingIds) {
          const req = store.get(id)
          req.onsuccess = () => {
            if (req.result) {
              const deserialized = deserializeRecord(req.result)
              this.memoryStore.set(id, deserialized)
              result.set(id, deserialized)
            }
            pending -= 1
            if (pending === 0) resolve()
          }
          req.onerror = () => {
            pending -= 1
            if (pending === 0) resolve()
          }
        }
      } catch {
        resolve()
      }
    })

    return result
  }

  public async putMany(records: DocVectorRecord[]): Promise<void> {
    if (!records || records.length === 0) return

    for (const rec of records) {
      this.memoryStore.set(rec.docId, rec)
    }

    const db = await this.getDb()
    if (!db) return

    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite")
        const store = tx.objectStore(STORE_NAME)
        for (const rec of records) {
          store.put(serializeRecord(rec))
        }
        tx.oncomplete = () => resolve()
        tx.onerror = () => resolve()
      } catch {
        resolve()
      }
    })
  }

  public async deleteMany(docIds: string[]): Promise<void> {
    if (!docIds || docIds.length === 0) return
    for (const id of docIds) {
      this.memoryStore.delete(id)
    }

    const db = await this.getDb()
    if (!db) return

    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite")
        const store = tx.objectStore(STORE_NAME)
        for (const id of docIds) {
          store.delete(id)
        }
        tx.oncomplete = () => resolve()
        tx.onerror = () => resolve()
      } catch {
        resolve()
      }
    })
  }

  public async clear(): Promise<void> {
    this.memoryStore.clear()
    const db = await this.getDb()
    if (!db) return

    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite")
        tx.objectStore(STORE_NAME).clear()
        tx.oncomplete = () => resolve()
        tx.onerror = () => resolve()
      } catch {
        resolve()
      }
    })
  }

  public async count(): Promise<number> {
    const db = await this.getDb()
    if (!db) return this.memoryStore.size

    return new Promise<number>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readonly")
        const req = tx.objectStore(STORE_NAME).count()
        req.onsuccess = () => resolve(req.result || 0)
        req.onerror = () => resolve(this.memoryStore.size)
      } catch {
        resolve(this.memoryStore.size)
      }
    })
  }
}

export default DocVectorStore
