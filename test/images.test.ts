import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Project } from '../src/config/schema.js';
import { imageStore, parseImages, splitImages, withImages } from '../src/web/images.js';

const png = Buffer.from('89504e470d0a1a0a', 'hex');
const dataUrl = (type: string, data: Buffer) => `data:${type};base64,${data.toString('base64')}`;

describe('parseImages', () => {
  it('reads data URLs of the allowed types', () => {
    expect(parseImages(undefined)).toEqual([]);
    const [img] = parseImages([dataUrl('image/png', png)]);
    expect(img?.type).toBe('image/png');
    expect(img?.data.equals(png)).toBe(true);
  });

  it('refuses other types, too many and bad values', () => {
    expect(() => parseImages([dataUrl('image/svg+xml', png)])).toThrow(/JPEG, PNG/);
    expect(() => parseImages(['not a data url'])).toThrow(/JPEG, PNG/);
    expect(() => parseImages(Array(7).fill(dataUrl('image/png', png)))).toThrow(/At most 6/);
    expect(() => parseImages('x')).toThrow(/list/);
  });
});

describe('withImages / splitImages', () => {
  it('adds a line per image and takes them out again', () => {
    const text = withImages('What is this?', ['/a/upload-1/image-1.png', '/a/upload-1/image-2.jpg']);
    expect(text).toBe(
      'What is this?\n\n[Attached image: /a/upload-1/image-1.png]\n[Attached image: /a/upload-1/image-2.jpg]',
    );
    expect(splitImages(text)).toEqual({
      text: 'What is this?',
      paths: ['/a/upload-1/image-1.png', '/a/upload-1/image-2.jpg'],
    });
    expect(withImages('hi', [])).toBe('hi');
    expect(splitImages('plain [Attached image: /x] text')).toEqual({
      text: 'plain [Attached image: /x] text',
      paths: [],
    });
  });
});

describe('imageStore', () => {
  const setup = () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'tara-images-'));
    const project = { dir: stateDir, config: { name: 'demo' } } as unknown as Project;
    return { stateDir, project, store: imageStore([project], stateDir) };
  };

  it('saves images in an upload folder of the project and serves only those', () => {
    const { stateDir, project, store } = setup();
    const [file] = store.save(project, [{ type: 'image/png', data: png }]);
    expect(file).toMatch(/scratch\/demo\/upload-[0-9a-f]{8}\/image-1\.png$/);
    expect(readFileSync(file as string).equals(png)).toBe(true);
    expect(store.file(file as string)).toMatchObject({ type: 'image/png' });

    // Not an upload folder, not an image name, or a link out of the folder: no.
    const other = path.join(stateDir, 'scratch', 'demo', 'chat-12345678');
    mkdirSync(other, { recursive: true });
    writeFileSync(path.join(other, 'image-1.png'), png);
    expect(store.file(path.join(other, 'image-1.png'))).toBeUndefined();
    const folder = path.dirname(file as string);
    writeFileSync(path.join(folder, 'secret.png'), png);
    expect(store.file(path.join(folder, 'secret.png'))).toBeUndefined();
    symlinkSync(path.join(other, 'image-1.png'), path.join(folder, 'image-9.png'));
    expect(store.file(path.join(folder, 'image-9.png'))).toBeUndefined();
    expect(store.file('/etc/passwd')).toBeUndefined();
  });
});
