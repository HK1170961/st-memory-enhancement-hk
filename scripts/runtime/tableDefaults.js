// Regeneration can remove the entire assistant message before the prompt is built.
// Anchor the snapshot to the preceding message, never to a reusable floor number alone.
export function captureDefaults(sheets, chat, index) {
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2)
    const previous = chat[index - 1]
    if (previous) previous.hkRetryAnchor = id
    return {
        id, mode: 'retry', first: index === 0,
        sheets: Object.fromEntries(sheets.map(s => [s.uid, s.hashSheet.map(row => row.slice())]))
    }
}

export function retryAt({ chat, chatMetadata }, index) {
    const snapshot = chatMetadata?.hkTableDefaults
    if (snapshot?.mode !== 'retry' || !Number.isInteger(index) || index < 0 || index > chat.length || chat[index]?.is_user) return
    if (index === 0 ? snapshot.first : chat[index - 1]?.hkRetryAnchor === snapshot.id) return snapshot
}

export function promptSnapshot(ctx) {
    const chat = ctx.chat
    const last = chat.length - 1
    // The assistant may already have been removed, including in group chats.
    return retryAt(ctx, chat.length) ?? retryAt(ctx, last)
}

// Seed the message itself for independent fills, empty responses and skipped fills.
// A re-render of the same swipe must not overwrite completed work.
export function seedReply(ctx, index) {
    const piece = ctx.chat[index]
    const snapshot = retryAt(ctx, index)
    if (!piece || !snapshot) return false
    const key = snapshot.id + ':' + (piece.swipe_id ?? 0)
    if (piece.hkRetrySeed === key && piece.hash_sheets) return false
    piece.hkRetrySeed = key
    piece.hash_sheets = structuredClone(snapshot.sheets)
    delete piece.tableEditMatches
    return true
}
