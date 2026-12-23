import { ChatMessage, MessageContentPart } from './openRouterClient';
import { isUserRequest, userRequestText } from './historyCompaction';

/** A conversation that ended while tool results were being given back: a task was interrupted. */
export function isSessionInterrupted(history: ChatMessage[]): boolean {
    if (history.length < 2) { return false; }
    const last = history[history.length - 1];
    if (last.role !== 'user') { return false; }
    // Extract text whether content is a plain string or a MessageContentPart array,
    // so a tool-result message stored as parts is not silently missed.
    const content = typeof last.content === 'string'
        ? last.content
        : (last.content as MessageContentPart[])
            .filter(p => p.type === 'text')
            .map(p => (p as { type: 'text'; text: string }).text)
            .join('');
    return content.startsWith('[Tool Results]');
}

/** The interrupted task, as the latest request the user wrote (its own words, without [Context]). */
export function interruptedTaskSummary(history: ChatMessage[]): string {
    for (let i = history.length - 1; i >= 0; i--) {
        if (isUserRequest(history[i])) {
            return userRequestText(history[i], 400).replace(/\s+/g, ' ').trim().slice(0, 80) || 'previous task';
        }
    }
    return 'previous task';
}
