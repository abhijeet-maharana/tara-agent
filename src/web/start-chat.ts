import type { ButtonTap } from '../bridge/bridge.js';
import type { Project } from '../config/schema.js';
import type { JobRef } from '../sessions/job-match.js';
import type { IncomingMessage } from '../sessions/manager.js';
import type { Store } from '../store/store.js';
import { type WebChat, webChannel } from './chat.js';
import type { CompletionOptions } from './completion.js';
import { type ImageStore, type ImageUpload, withImages } from './images.js';
import { AUTO_PROJECT, pickProject } from './picker.js';

/**
 * Chats started from the Inbox (`POST /chat`): a dashboard thread in the project, its first message
 * handed to the session manager. With `auto` the picker chooses the project (picker.ts), and the thread
 * gets a note saying so, with an "Ask in <project>" button for each other project (`tara:move:<name>`).
 * Auto never picks a project whose runs go as another user (`claude.runAsFor`).
 */
export interface StartChatDeps {
  projects: Project[];
  web: Pick<WebChat, 'post' | 'postBlocks' | 'update'>;
  store: Pick<Store, 'webThread'>;
  /** The session manager's `handle`. */
  handle: (msg: IncomingMessage) => Promise<void>;
  /** Stops what runs in a thread (by its key, `<channel>:<ts>`). */
  stop: (key: string) => void;
  jobs: (project: string) => JobRef[];
  picker?: CompletionOptions;
  threadPath: (channel: string, ts: string) => string;
  /** Saves images attached to the first message (images.ts). */
  images?: Pick<ImageStore, 'save'>;
}

const titleOf = (p: Project) => p.config.title ?? p.config.name;

export function chatStarter(d: StartChatDeps) {
  const start = async (name: string, asked: string, images: ImageUpload[] = []) => {
    const pick =
      name === AUTO_PROJECT
        ? await pickProject(
            asked,
            // A project that runs as another user (full access) is only ever chosen by hand.
            d.projects
              .filter((p) => !p.runAs)
              .map((p) => ({
                name: p.config.name,
                title: titleOf(p),
                about: p.config.about,
                jobs: d.jobs(p.config.name),
              })),
            d.picker,
          )
        : undefined;
    const project = d.projects.find((p) => p.config.name === (pick?.project ?? name));
    if (!project) throw new Error(`No project "${name}"`);
    // Saved in the chosen project, so its runs can read them.
    if (images.length && !d.images) throw new Error('Images are not set up here');
    const text = withImages(asked, d.images?.save(project, images) ?? []);
    const channel = webChannel(project.config.name);
    const user = 'dashboard';
    const ts = await d.web.post(channel, undefined, text, user);
    if (pick && pick.how !== 'only') {
      const note = `🧭 Auto-picked *${titleOf(project)}*${pick.how === 'default' ? " (the picker didn't answer)" : ''}.`;
      await d.web.postBlocks(channel, ts, note, [
        { type: 'section', text: { type: 'mrkdwn', text: `${note} Wrong project?` } },
        {
          type: 'actions',
          elements: d.projects
            .filter((p) => p !== project)
            .map((p) => ({
              type: 'button',
              action_id: `tara:move:${p.config.name}`,
              value: p.config.name,
              text: { type: 'plain_text', text: `Ask in ${titleOf(p)}` },
            })),
        },
      ]);
    }
    void d.handle({ channel, threadTs: ts, ts, user, text });
    return { channel, ts };
  };

  /** "Ask in <project>": stops this thread's run and asks its first message there. → the new thread's path. */
  const move = async (tap: ButtonTap): Promise<{ url: string } | undefined> => {
    const threadTs = tap.threadTs ?? tap.messageTs;
    const target = d.projects.find((p) => p.config.name === tap.value);
    const asked = d.store.webThread(tap.channel, threadTs).find((m) => m.user);
    if (!target || !asked) return undefined;
    d.stop(`${tap.channel}:${threadTs}`);
    const moved = await start(target.config.name, asked.text);
    const url = d.threadPath(moved.channel, moved.ts);
    await d.web.update(tap.channel, tap.messageTs, `➡️ Moved to ${titleOf(target)}`, [
      { type: 'section', text: { type: 'mrkdwn', text: `➡️ Moved to <${url}|${titleOf(target)}>.` } },
    ]);
    return { url };
  };

  return { start, move };
}
