/**
 * A check of a browser page, as the agent asks it (browser_expect): an element shows a text, is visible,
 * hidden, there or absent, or the page shows a text. Codico runs it itself, waiting for the page to update.
 * The editor's browser and the CLI's use it.
 */
import type { Page } from 'playwright-core';

export interface Expectation {
    /** A CSS selector; the whole page when absent. */
    selector?: string;
    /** Text that must be in the element (or the page). */
    text?: string;
    /** For a selector: it is visible, hidden, there at all, or absent. Default: visible, or contains the text. */
    state?: 'visible' | 'hidden' | 'exists' | 'absent';
    timeoutMs?: number;
}

/**
 * Checks the page, waiting up to the timeout for the condition to hold (pages update after
 * a click). The result is Codico's own observation, for the acceptance evidence.
 */
export async function expectOnPage(page: Page, expectation: Expectation): Promise<{ passed: boolean; detail: string }> {
    const timeout = Math.max(500, Math.min(30_000, expectation.timeoutMs ?? 5000));
    const { selector, text } = expectation;
    const state = expectation.state ?? (text ? undefined : 'visible');
    const until = Date.now() + timeout;
    let last = '';
    for (;;) {
        try {
            const result = await check(page, selector, text, state);
            if (result.passed) { return result; }
            last = result.detail;
        } catch (error) { last = error instanceof Error ? error.message.split('\n')[0] : String(error); }
        if (Date.now() >= until) { return { passed: false, detail: `${last} (waited ${timeout} ms)` }; }
        await page.waitForTimeout(250);
    }
}

async function check(page: Page, selector: string | undefined, text: string | undefined, state: Expectation['state']): Promise<{ passed: boolean; detail: string }> {
    if (!selector) {
        const body = await page.evaluate('document.body ? document.body.innerText : ""') as string;
        return body.includes(text ?? '') ? { passed: true, detail: 'the page shows the text' } : { passed: false, detail: 'the page does not show the text' };
    }
    const element = await page.$(selector);
    if (state === 'absent') { return element ? { passed: false, detail: 'the element is there' } : { passed: true, detail: 'no such element' }; }
    if (!element) { return { passed: false, detail: 'no element matches the selector' }; }
    if (state === 'exists') { return { passed: true, detail: 'the element is there' }; }
    const visible = await element.isVisible();
    if (state === 'hidden') { return visible ? { passed: false, detail: 'the element is visible' } : { passed: true, detail: 'the element is hidden' }; }
    if (!visible) { return { passed: false, detail: 'the element is not visible' }; }
    if (text === undefined) { return { passed: true, detail: 'the element is visible' }; }
    const content = ((await element.innerText().catch(() => null)) ?? (await element.textContent()) ?? '').replace(/\s+/g, ' ').trim();
    const value = await element.inputValue().catch(() => undefined);
    if (content.includes(text) || value?.includes(text)) { return { passed: true, detail: `the element shows "${(value?.includes(text) ? value : content).slice(0, 120)}"` }; }
    return { passed: false, detail: `the element shows "${(content || value || '').slice(0, 120)}"` };
}
