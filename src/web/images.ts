import { randomUUID } from 'node:crypto';
import { realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Project } from '../config/schema.js';
import { scratchRoot, sessionScratch } from '../runner/workspace.js';

/**
 * Images attached in a dashboard chat box (the Inbox's and a session page's). The browser sends them as
 * data URLs with the message; they are saved in a scratch folder of the project (`upload-<id>`, swept
 * like any session's after `scratchDays`), and the message Claude gets ends with one line per image,
 * `[Attached image: <path>]`, which it opens with its Read tool. The pages show those lines as
 * thumbnails (`GET /uploads?p=<path>`).
 */

export interface ImageUpload {
  type: string;
  data: Buffer;
}

const TYPES: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};
const MIME = Object.fromEntries(Object.entries(TYPES).map(([type, ext]) => [ext, type]));

export const MAX_IMAGES = 6;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
/** A request body that carries images: up to MAX_IMAGES of them, base64. */
export const IMAGES_BODY_BYTES = 16 * 1024 * 1024;

/** `images` of a request body (data URLs) → the images; throws a message for the person on a bad one. */
export function parseImages(v: unknown): ImageUpload[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new Error('"images" must be a list');
  if (v.length > MAX_IMAGES) throw new Error(`At most ${MAX_IMAGES} images per message`);
  return v.map((url) => {
    const m = typeof url === 'string' ? /^data:([\w/+.-]+);base64,([A-Za-z0-9+/=]+)$/.exec(url) : null;
    const type = m?.[1]?.toLowerCase();
    if (!m || !type || !TYPES[type]) throw new Error('Images must be JPEG, PNG, WebP or GIF');
    const data = Buffer.from(m[2] as string, 'base64');
    if (!data.length) throw new Error('An image is empty');
    if (data.length > MAX_IMAGE_BYTES) throw new Error('An image is over 8 MB');
    return { type, data };
  });
}

const LINE = /^\[Attached image: (\/[^\]\n]+)\]$/;

/** The message with a line per saved image after it, as Claude gets it. */
export function withImages(text: string, paths: string[]): string {
  return paths.length ? `${text}\n\n${paths.map((p) => `[Attached image: ${p}]`).join('\n')}` : text;
}

/** A message's text without its image lines, and the images' paths. */
export function splitImages(text: string): { text: string; paths: string[] } {
  const paths: string[] = [];
  const kept = text.split('\n').filter((line) => {
    const m = LINE.exec(line.trim());
    if (m) paths.push(m[1] as string);
    return !m;
  });
  return paths.length ? { text: kept.join('\n').trim(), paths } : { text, paths };
}

/** Saves images for a project's runs, and finds a saved one again for the pages. */
export function imageStore(projects: Project[], stateDir: string) {
  return {
    /** Saves them in a new upload folder of the project → their paths. */
    save(project: Project, images: ImageUpload[]): string[] {
      if (!images.length) return [];
      const dir = sessionScratch(project, stateDir, 'upload', randomUUID());
      return images.map((img, i) => {
        const file = path.join(dir, `image-${i + 1}.${TYPES[img.type]}`);
        writeFileSync(file, img.data, { mode: 0o644 });
        return file;
      });
    },
    /** A saved image's real path and type, only inside a project's upload folders; else undefined. */
    file(p: string): { path: string; type: string } | undefined {
      let real: string;
      try {
        real = realpathSync(p);
      } catch {
        return undefined;
      }
      const ext = path.extname(real).slice(1).toLowerCase();
      if (!MIME[ext] || !/^image-\d+$/.test(path.basename(real, path.extname(real)))) return undefined;
      const folder = path.dirname(real);
      if (!/^upload-[0-9a-f]{8}$/.test(path.basename(folder))) return undefined;
      const inRoot = projects.some((project) => {
        try {
          return realpathSync(scratchRoot(project, stateDir)) === path.dirname(folder);
        } catch {
          return false;
        }
      });
      return inRoot ? { path: real, type: MIME[ext] as string } : undefined;
    },
  };
}

export type ImageStore = ReturnType<typeof imageStore>;
