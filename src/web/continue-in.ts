import type { Project } from '../config/schema.js';
import type { IncomingMessage, Logger } from '../sessions/manager.js';
import type { Item } from '../store/store.js';
import type { WebChat } from './chat.js';

/**
 * "Do it with full access" on a "run this yourself" card (host `claude.chatRunAs`): the decision goes
 * back to the card's own thread as a person's message, so the conversation moves to the chat user (the
 * owner's account) and runs the command itself, then finishes the task. A card with no thread (a
 * project server raised it) starts a chat in its project instead. See docs/security.md "Chats that run
 * as another user".
 */

export interface ContinuerDeps {
  projects: Project[];
  /** The chat user (host `claude.chatRunAs`), named in the message. */
  user: string;
  web: Pick<WebChat, 'postBlocks'>;
  /** Continues a thread with a person's message (SessionManager.handle). */
  handle: (msg: IncomingMessage) => Promise<void>;
  /** Starts a chat in a project with its first message (chatStarter's `start`). */
  start: (project: string, text: string) => Promise<{ channel: string; ts: string }>;
  log: Logger;
}

/** The card option that continues with full access. */
export const CONTINUE_LABEL = 'Do it with full access';

/** Continues a decided "run this yourself" card as the chat user. */
export function cardContinuer(d: ContinuerDeps) {
  return async (item: Item, by: string, note?: string): Promise<void> => {
    const from = d.projects.find((p) => p.config.name === item.project);
    const text = [
      `USER DECISION on "${item.title}": ${CONTINUE_LABEL} (chosen on the Approvals page by ${by})`,
      `This conversation now runs as ${d.user}, with that user's rights (sudo too). Check that the command does what the card's reason needs and nothing more, run it yourself, check that it worked, then finish the task it was for. The card is closed.${from ? ` The work is in ${from.dir}: use absolute paths there.` : ''}`,
      ...(note ? [`Note: ${note}`] : []),
      `The card:\n${item.body ?? ''}`,
    ].join('\n\n');
    try {
      if (item.channel && item.threadTs)
        await d.handle({
          channel: item.channel,
          threadTs: item.threadTs,
          ts: item.threadTs,
          user: by,
          text,
          fullAccess: true,
        });
      else await d.start(item.project, text);
    } catch (err) {
      d.log.error(`[${item.project}] item ${item.id}: could not continue: ${(err as Error).message}`);
      if (item.channel && item.threadTs) {
        const said = `⚠️ Could not continue with full access: ${(err as Error).message}. Run the command yourself, then reply here.`;
        await d.web.postBlocks(item.channel, item.threadTs, said, [
          { type: 'section', text: { type: 'mrkdwn', text: said } },
        ]);
      }
    }
  };
}
