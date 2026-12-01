import type {
  ChatAttachmentMeta,
  SerializedImageAttachment,
} from '@velaros-ai/ui/conversation/contracts'

const Store = 'images'
let database: Promise<IDBDatabase> | undefined

function openDatabase(): Promise<IDBDatabase> {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('workbench-chat-attachments', 1)
    request.onupgradeneeded = () => request.result.createObjectStore(Store)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  return database
}

export async function saveWorkbenchChatImages(
  attachments: readonly ChatAttachmentMeta[],
  files: readonly File[]
): Promise<void> {
  if (!attachments.some(({ kind }) => kind === 'image')) return
  const db = await openDatabase()
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(Store, 'readwrite')
    const store = transaction.objectStore(Store)
    transaction.oncomplete = () => resolve()
    transaction.onabort = () => reject(transaction.error)
    attachments.forEach((attachment, index) => {
      if (attachment.kind === 'image') store.put(files[index]!, attachment.id)
    })
  })
}

export async function readWorkbenchChatImages(
  attachments: readonly ChatAttachmentMeta[]
): Promise<SerializedImageAttachment[]> {
  const db = await openDatabase()
  const store = db.transaction(Store).objectStore(Store)
  const files = await Promise.all(
    attachments
      .filter((attachment) => attachment.kind === 'image')
      .map(
        (attachment) =>
          new Promise<{ attachment: ChatAttachmentMeta; blob: Blob | undefined }>(
            (resolve, reject) => {
              const request = store.get(attachment.id)
              request.onsuccess = () => resolve({ attachment, blob: request.result })
              request.onerror = () => reject(request.error)
            }
          )
      )
  )
  return Promise.all(
    files
      .filter((entry) => !!entry.blob)
      .map(async ({ attachment, blob }) => ({
        id: attachment.id,
        kind: 'image' as const,
        filename: attachment.name,
        mediaType: attachment.mediaType,
        size: attachment.size,
        data: encodeBase64(new Uint8Array(await blob!.arrayBuffer())),
      }))
  )
}

export function encodeBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let index = 0; index < bytes.length; index += chunk)
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk))
  return btoa(binary)
}
