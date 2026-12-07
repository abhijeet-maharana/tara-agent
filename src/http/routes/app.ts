import { IMAGES_BODY_BYTES } from '../../web/images.js';
import { AUTO_PROJECT } from '../../web/picker.js';
import type { ServerContext } from '../context.js';
import { HttpError, readBytes, readJson, str } from '../io.js';
import { type Route, route } from '../router.js';

/**
 * The installed app's API (the dashboard as a PWA, see http/pwa.ts). Each needs an unlocked browser
 * on another device, like decisions.
 *
 *   POST /chat               {project, text, images?} starts a dashboard conversation → {url} of its page;
 *                            project `auto` lets the picker choose (with `autoPick`); `images`: data
 *                            URLs of attached images (src/web/images.ts)
 *   POST /voice              a voice note (raw audio body, its type in content-type) → {text}
 *   POST /notify/test        one test alert to `notify.channel` in Slack → {sent, failed}
 */

/** Voice notes up to this size (a few minutes of compressed audio). */
const VOICE_BYTES = 15 * 1024 * 1024;

/** The file format the speech model is told, from the recording's content type. */
export function audioFormat(contentType: string | undefined): string | undefined {
  const type = (contentType ?? '').split(';')[0]?.trim().toLowerCase();
  const formats: Record<string, string> = {
    'audio/mp4': 'm4a',
    'audio/x-m4a': 'm4a',
    'audio/aac': 'aac',
    'audio/webm': 'webm',
    'audio/ogg': 'ogg',
    'audio/mpeg': 'mp3',
    'audio/wav': 'wav',
    'audio/x-wav': 'wav',
  };
  return type ? formats[type] : undefined;
}

export function appRoutes(c: ServerContext): Route<unknown>[] {
  const { options } = c;
  const { notifier, transcribe, startChat } = options;
  return [
    ...(startChat
      ? [
          route('POST /chat', async ({ req }) => {
            c.human(req);
            const body = await readJson(req, IMAGES_BODY_BYTES);
            const project = str(body.project);
            const images = c.images(body.images);
            const text = c.messageText(body.text, images.length);
            const auto = project === AUTO_PROJECT && options.autoPick;
            if (!project || !(auto || c.project(project))) throw new HttpError(400, 'Pick a project');
            const { channel, ts } = await startChat(project, text, images);
            return { ok: true, url: `/t/${encodeURIComponent(channel)}/${encodeURIComponent(ts)}` };
          }),
        ]
      : []),
    ...(transcribe
      ? [
          route('POST /voice', async ({ req }) => {
            c.human(req);
            const format = audioFormat(req.headers['content-type']);
            if (!format) throw new HttpError(415, 'Send audio (mp4, webm, ogg, mp3 or wav)');
            const audio = await readBytes(req, VOICE_BYTES);
            if (!audio.length) throw new HttpError(400, 'The recording is empty');
            const text = await transcribe(audio, format);
            if (!text) throw new HttpError(502, 'No speech model could transcribe it; try again or type it');
            return { text };
          }),
        ]
      : []),
    route('POST /notify/test', async ({ req }) => {
      c.human(req);
      if (!notifier) throw new HttpError(404, 'Alerts are off: set `notify` in the host config');
      return notifier.send({ title: 'Test alert', body: 'Alerts reach this Slack channel.', url: '/inbox' });
    }),
  ];
}
