"use client";

import { upload } from "@vercel/blob/client";
import { at } from "../mount";
import { MULTIPART_OVER_BYTES } from "../files-shared";
import { attachPathname, attachmentType, newFileId, safeFileName, type EmailAttachment } from "./attachments-shared";

/**
 * Upload one email attachment. On Vercel the bytes go straight to Blob storage (no request-size
 * cap); in local dev they go through /api/email/attachments. The server re-checks everything
 * (it exists, its size, its type) when the blast is created.
 */
export async function uploadAttachment(file: File, mode: string, onProgress: (pct: number) => void): Promise<EmailAttachment> {
  const id = newFileId();
  const type = attachmentType(file.name, file.type);
  if (mode === "vercel") {
    await upload(attachPathname(id, file.name), file, {
      access: "public",
      handleUploadUrl: at("/api/email/attachments/upload"),
      multipart: file.size > MULTIPART_OVER_BYTES,
      contentType: type,
      onUploadProgress: ({ percentage }) => onProgress(Math.min(99, Math.round(percentage))),
    });
    return { id, name: safeFileName(file.name), size: file.size, type };
  }
  if (mode !== "local") throw new Error("File storage isn't set up on this deployment");
  const res = await fetch(at("/api/email/attachments"), {
    method: "POST",
    headers: { "x-file-id": id, "x-file-name": encodeURIComponent(file.name), "content-type": type },
    body: file,
  });
  const j = (await res.json().catch(() => ({}))) as Partial<EmailAttachment> & { error?: string };
  if (!res.ok || !j.id) throw new Error(j.error || `Upload failed (HTTP ${res.status})`);
  return { id: j.id, name: j.name || safeFileName(file.name), size: j.size ?? file.size, type: j.type || type };
}
