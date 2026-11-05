import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { FastifyRequest } from 'fastify';
import { ValidationError, type UploadedFile } from '@vmc/core';

export interface MultipartForm {
  fields: Record<string, string>;
  file?: UploadedFile & { fieldName: string; mimeType: string };
}

/**
 * Consumes a multipart request, streaming the (single) file straight to disk
 * so large videos never sit in memory. Returns plain text fields alongside.
 */
export async function readMultipart(request: FastifyRequest, uploadsDir: string): Promise<MultipartForm> {
  if (!request.isMultipart()) throw new ValidationError('Expected a multipart/form-data request');
  const form: MultipartForm = { fields: {} };
  try {
    for await (const part of request.parts()) {
      if (part.type === 'file') {
        if (form.file) {
          part.file.resume();
          throw new ValidationError('Only one file may be uploaded per request');
        }
        const tempPath = path.join(uploadsDir, `${randomUUID()}${path.extname(part.filename).toLowerCase()}`);
        await pipeline(part.file, createWriteStream(tempPath));
        if (part.file.truncated) {
          await rm(tempPath, { force: true });
          throw new ValidationError('Uploaded file exceeds the maximum allowed size');
        }
        form.file = { tempPath, originalName: part.filename, fieldName: part.fieldname, mimeType: part.mimetype };
      } else if (typeof part.value === 'string') {
        form.fields[part.fieldname] = part.value;
      }
    }
  } catch (error) {
    if (form.file) await rm(form.file.tempPath, { force: true });
    throw error;
  }
  return form;
}

/** Converts empty strings to undefined so optional schema fields behave. */
export function blankToUndefined(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === '' ? undefined : value;
}
