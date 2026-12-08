import { detectXhsPageState, waitForStableXhsPageState, } from "../../browser/xiaohongshu-page-state.js";
import { extractXhsSearchState, } from "../browser-scripts/xiaohongshu.js";
/**
 * Find the usable search field in either XHS home layout. Serialized into the browser by CdpPage.call.
 * @returns The visible, editable field selector, or null while neither field is usable.
 */
export function findVisibleXhsSearchControl() {
    for (const selector of ["#search-input-in-feeds", "#search-input"]) {
        const element = document.querySelector(selector);
        if (!element || element.disabled || element.readOnly || element.closest('[aria-hidden="true"], [inert]'))
            continue;
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        if (style.display !== "none" && style.visibility === "visible" && rect.width > 0 && rect.height > 0)
            return selector;
    }
    return null;
}
/**
 * Enter XHS search through the visible home-page controls, never a direct search URL.
 * @param page Operation-owned browser page.
 * @param query Topic text with the platform prefix already removed.
 * @param signal Cancellation for browser operations and readiness polling.
 * @returns Authentication, control availability, or submitted search readiness and its page URL.
 */
export async function navigateXhsSearchViaUi(page, query, signal, sort) {
    await page.navigate("https://www.xiaohongshu.com/explore", signal);
    await page.waitForLoad(signal);
    const initialState = await waitForStableXhsPageState(page, signal);
    if (initialState !== "ready") {
        return { state: initialState, stage: "explore", url: await page.evaluate("location.href", signal) };
    }
    const controlDeadline = Date.now() + 8000;
    let selector = null;
    do {
        if (signal?.aborted)
            throw new Error("Xiaohongshu UI search aborted");
        selector = await page.call(findVisibleXhsSearchControl, [], signal);
        if (selector)
            break;
        await new Promise((resolve) => setTimeout(resolve, 250));
    } while (Date.now() < controlDeadline);
    if (!selector || !await page.focus(selector, signal)) {
        return { state: "search-control-unavailable", stage: "explore", url: await page.evaluate("location.href", signal) };
    }
    await page.insertText(query, signal);
    const clicked = selector === "#search-input" && await page.click(".input-button .search-icon, .input-button", signal);
    if (!clicked)
        await page.pressKey("Enter", signal);
    const startedAt = Date.now();
    let lastBlockedState;
    let blockedRepeats = 0;
    while (Date.now() - startedAt < 12000) {
        if (signal?.aborted)
            throw new Error("Xiaohongshu UI search aborted");
        const state = await page.call(detectXhsPageState, [], signal);
        const url = await page.evaluate("location.href", signal);
        if (state !== "ready") {
            if (state === lastBlockedState)
                blockedRepeats++;
            else {
                lastBlockedState = state;
                blockedRepeats = 1;
            }
            if (blockedRepeats >= 3)
                return { state, stage: "after-submit", url };
            await new Promise((resolve) => setTimeout(resolve, 250));
            continue;
        }
        else {
            lastBlockedState = undefined;
            blockedRepeats = 0;
        }
        if (url.includes("/search_result")) {
            const structured = await page.call(extractXhsSearchState, [], signal);
            const domCount = await page.evaluate("document.querySelectorAll('section.note-item').length", signal);
            if ((structured.available && structured.feeds.length > 0) || domCount > 0) {
                if (sort && sort !== "general") {
                    const sortTagMap = {
                        time_descending: "最新",
                        popularity_descending: "最多点赞",
                        comment_descending: "最多评论",
                        collect_descending: "最多收藏",
                    };
                    const targetTag = sortTagMap[sort];
                    if (targetTag) {
                        await page.evaluate(`((tagName) => {
                const panel = document.querySelector(".filter-panel, .filter-container");
                if (!panel) {
                  const filterBtn = document.querySelector(".filter") || document.querySelector(".filter-icon");
                  if (filterBtn) filterBtn.click();
                }
                const allTags = Array.from(document.querySelectorAll(".filter-panel .tags, .filter-container .tags"));
                const target = allTags.find(t => t.textContent.trim() === tagName);
                if (target) target.click();
              })(${JSON.stringify(targetTag)})`, signal).catch(() => { });
                    }
                }
                return { state: "ready", stage: "after-submit", url };
            }
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return {
        state: "navigation-failed",
        stage: "after-submit",
        url: await page.evaluate("location.href", signal),
    };
}
