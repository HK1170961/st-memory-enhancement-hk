// Cell history is append-only. Keep the exact cell IDs, without copying chat text.
export function captureDefaults(sheets) {
    return {
        id: Date.now().toString(36) + Math.random().toString(36).slice(2),
        sheets: Object.fromEntries(sheets.map(s => [s.uid, s.hashSheet.map(row => row.slice())]))
    }
}

export function protectedCount(defaults) {
    return Object.values(defaults?.sheets ?? {}).reduce((n, rows) => n + rows.length - 1, 0)
}

// A message from before this save cannot supply newer rows. Leave history untouched.
export function activeHashes(piece, defaults) {
    if (!defaults) return piece.hash_sheets
    const hashes = { ...piece.hash_sheets }
    for (const [uid, rows] of Object.entries(defaults.sheets)) {
        if (!hashes[uid] || piece.hkDefaultIds?.[uid] !== (defaults.revisions?.[uid] ?? defaults.id)) hashes[uid] = rows
    }
    return hashes
}

export function recordSheetSave(piece, sheet, defaults, manual) {
    const saved = defaults?.sheets[sheet.uid]
    if (!saved) return
    if (manual) {
        // Carry manual corrections forward, without protecting new rows.
        const locked = new Set(saved.slice(1).map(row => row[0]))
        const corrected = sheet.hashSheet
            .filter((row, i) => !i || locked.has(row[0])).map(row => row.slice())
        if (JSON.stringify(corrected) !== JSON.stringify(saved)) {
            defaults.sheets[sheet.uid] = corrected
            defaults.revisions ??= {}
            defaults.revisions[sheet.uid] = Date.now().toString(36) + Math.random().toString(36).slice(2)
        }
    }
    piece.hkDefaultIds ??= {}
    piece.hkDefaultIds[sheet.uid] = defaults.revisions?.[sheet.uid] ?? defaults.id
}

export function defaultPrompt(sheets, defaults) {
    if (!defaults) return ''
    const rules = []
    sheets.forEach((sheet, i) => {
        const ids = new Set(defaults.sheets[sheet.uid]?.slice(1).map(row => row[0]))
        const locked = sheet.hashSheet.slice(1).flatMap((row, j) => ids.has(row[0]) ? [j] : [])
        if (locked.length) rules.push('表' + i + '的行号 ' + locked.join(','))
    })
    return rules.length ? '\n以下默认行只读，禁止修改或删除：' + rules.join('；') +
        '。可用 insertRow 新增，下一次填表才可修改或删除新增行。' : ''
}

// Freeze eligibility before sorting/executing this response, including deletes after inserts.
export function editGuard(sheets, defaults) {
    if (!defaults) return () => true
    const editable = sheets.map(sheet => {
        const saved = defaults.sheets[sheet.uid]
        if (!saved) return null
        const locked = new Set(saved.slice(1).map(row => row[0]))
        return new Set(sheet.hashSheet.slice(1).map(row => row[0]).filter(id => !locked.has(id)))
    })
    return ({ type, action: { tableIndex, rowIndex, data } }) => {
        const allowed = editable[tableIndex]
        if (!allowed) return true
        if (type === 'insert') return !!data && Object.keys(data).length > 0
        return Number.isInteger(rowIndex) && rowIndex >= 0 &&
            allowed.has(sheets[tableIndex].hashSheet[rowIndex + 1]?.[0])
    }
}
