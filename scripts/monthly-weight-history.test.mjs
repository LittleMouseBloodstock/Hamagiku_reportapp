import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const requireFrontend = createRequire(path.join(root, 'frontend/package.json'));
const ts = requireFrontend('typescript');
const { transformSync } = requireFrontend('esbuild');
const React = requireFrontend('react');
const { renderToStaticMarkup } = requireFrontend('react-dom/server');
const NativeDate = Date;
class ClockDate extends NativeDate {
    constructor(...args) { super(...(args.length ? args : ['2026-11-27T03:00:00.000Z'])); }
    static now() { return new NativeDate('2026-11-27T03:00:00.000Z').getTime(); }
}

// 本番コンポーネント内の実関数を取り出す。テスト用の再実装へ差し替えない。
function loadFunctions(relative, names, bindings = {}) {
    const source = readFileSync(path.join(root, relative), 'utf8');
    const tree = ts.createSourceFile(relative, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const found = new Map();
    function visit(node) {
        if (ts.isVariableDeclaration(node) && names.includes(node.name.getText(tree)) && node.initializer) {
            found.set(node.name.getText(tree), node.initializer.getText(tree));
        }
        ts.forEachChild(node, visit);
    }
    visit(tree);
    for (const name of names) assert.ok(found.has(name), `${relative}: ${name} が必要です`);
    const body = names.map(name => `const ${name} = ${found.get(name)};`).join('\n');
    const { code } = transformSync(body + `\nmodule.exports = { ${names.join(',')} };`, { loader: 'tsx', format: 'cjs', jsxFactory: 'React.createElement' });
    const sandbox = { module: { exports: {} }, Date: ClockDate, React, console, URLSearchParams, ...bindings };
    vm.runInNewContext(code, sandbox, { timeout: 1000 });
    return { ...sandbox.module.exports, source };
}

const single = loadFunctions('frontend/app/reports/[id]/page.tsx', ['getMonthInfo', 'getWeightHistoryCutoffDate', 'getWeightHistoryPath', 'buildWeightHistoryFromWeights']);
const batch = loadFunctions('frontend/app/dashboard/clients/[id]/reports/page.tsx', ['getWeightHistoryCutoffDate', 'getWeightHistoryPath', 'buildWeightHistoryFromMeasurements']);
const chart = loadFunctions('frontend/components/ReportTemplate.tsx', ['formatWeightHistoryLabel', 'SimpleLineChart']);
const read = (impl, rows, date) => {
    const query = new URL(impl.getWeightHistoryPath('horse-a', date), 'https://local.invalid/').searchParams;
    assert.equal(query.get('horse_id'), 'eq.horse-a');
    assert.equal(query.get('weight'), 'gt.0');
    assert.equal(query.get('order'), 'measured_at.desc');
    assert.equal(query.get('limit'), '6');
    assert.match(query.get('measured_at'), /^lte\.\d{4}-\d{2}-\d{2}$/);
    const cutoff = query.get('measured_at').slice(4);
    const fetched = rows.filter(r => r.weight > 0 && r.measured_at <= cutoff)
        .sort((a, b) => new NativeDate(b.measured_at) - new NativeDate(a.measured_at))
        .slice(0, Number(query.get('limit')));
    return JSON.parse(JSON.stringify((impl.buildWeightHistoryFromWeights || impl.buildWeightHistoryFromMeasurements)(fetched)));
};
const row = (date, weight) => Object.freeze({ measured_at: date, weight });
const dates = ['2026-09-25', '2026-10-02', '2026-10-09', '2026-10-16', '2026-10-23', '2026-10-30', '2026-11-06', '2026-11-13', '2026-11-20'];

test('0/1/2/4/6/9件を単票・一括とも最大6件、実測の古い順に表示する', () => {
    for (const count of [0, 1, 2, 4, 6, 9]) {
        const rows = Object.freeze(dates.slice(0, count).map((date, i) => row(date, 440 + i)));
        const expected = rows.slice(-6).map(r => r.weight);
        for (const impl of [single, batch]) {
            const result = read(impl, rows, '2026.11.27');
            assert.deepEqual(result.map(r => r.value), expected);
            assert.equal(result.length, Math.min(count, 6));
            assert.deepEqual(result.map(r => r.measuredAt.slice(0, 10)), rows.slice(-6).map(r => r.measured_at));
        }
    }
});

test('同じ月の週次6件が月単位で潰れない', () => {
    const rows = [1, 5, 9, 13, 17, 21].map((day, i) => row(`2026-11-${String(day).padStart(2, '0')}`, 440 + i));
    for (const impl of [single, batch]) assert.equal(read(impl, rows, '2026.11.27').length, 6);
});

test('基準日の最後まで含み、翌日0時と未来は含めない', () => {
    const rows = [row('2026-11-26', 440), row('2026-11-27', 441), row('2026-11-28', 999), row('2026-12-01', 998)];
    for (const impl of [single, batch]) assert.deepEqual(read(impl, rows, '2026.11.27').map(r => r.value), [440, 441]);
});

test('無効な体重は6件制限の前に除外し、6か月より古い実測も取得する', () => {
    const rows = [row('2025-01-01', 410), ...dates.slice(-5).map((date, i) => row(date, 440 + i)), row('2026-11-25', null), row('2026-11-26', 0), row('2026-11-27', -1)];
    for (const impl of [single, batch]) assert.deepEqual(read(impl, rows, '2026.11.27').map(r => r.value), [410, 440, 441, 442, 443, 444]);
});

test('過去月・英語月・年跨ぎの基準日が単票と一括で一致する', () => {
    for (const date of ['2026.10', '2026-10', '10/2026', 'October 2026', '2025.12']) {
        assert.equal(single.getWeightHistoryCutoffDate(date), batch.getWeightHistoryCutoffDate(date));
        const expected = date === '2025.12' ? '2025-12-31' : '2026-10-31';
        assert.equal(single.getWeightHistoryCutoffDate(date), expected);
    }
});

test('当月の月次基準は本日末で、未来の予約測定を表示しない', () => {
    const rows = [row('2026-11-27', 440), row('2026-11-28', 999)];
    for (const impl of [single, batch]) assert.deepEqual(read(impl, rows, '2026.11').map(r => r.value), [440]);
});

test('実測日ラベルを保持し、1件は中央に描画、0件は空表示になる', () => {
    const point = { label: '11/27', measuredAt: '2026-11-27', value: 473 };
    assert.equal(chart.formatWeightHistoryLabel(point, 'ja'), '11/27');
    assert.equal(chart.formatWeightHistoryLabel(point, 'en'), '27/11');
    assert.equal(chart.formatWeightHistoryLabel({ label: '10月', monthKey: '2026-10', value: 400 }, 'ja'), '26/10');
    const html = renderToStaticMarkup(React.createElement(chart.SimpleLineChart, { data: [point], color: '#1a3c34', lang: 'ja' }));
    assert.equal((html.match(/<circle /g) || []).length, 1);
    assert.match(html, /cx="110"/);
    assert.match(html, />473<\/text>/);
    assert.doesNotMatch(html, /NaN|Infinity/);
    assert.equal(renderToStaticMarkup(React.createElement(chart.SimpleLineChart, { data: [], color: '#1a3c34', lang: 'ja' })), '');
});




function changeHarness() {
    const requests = [];
    const state = { initial: { reportDate: '2026.11', commentJp: '保存時の本文', weightHistory: [{ value: 999 }] } };
    const bindings = {
        useCallback: callback => callback, horseId: 'horse-a', reportType: 'monthly', session: { access_token: 'test-only' },
        reportDataRef: { current: { ...state.initial } }, weightHistoryRequestRef: { current: 0 }, weightHistoryRefreshRef: { current: null }, suppressDirtyRef: { current: false },
        setInitialData: update => { state.initial = typeof update === 'function' ? update(state.initial) : update; },
        setIsDirty: () => {}, setAutosaveStatus: () => {},
        fetchWeightHistoryForReport: (horse, date) => new Promise((resolve, reject) => requests.push({ horse, date, resolve, reject }))
    };
    const { handleDataChange } = loadFunctions('frontend/app/reports/[id]/page.tsx', ['handleDataChange'], bindings);
    return { state, requests, bindings, change: handleDataChange };
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test('対象月変更で本文を巻き戻さず、取得中の追加編集も保持する', async () => {
    const h = changeHarness();
    h.change({ reportDate: '2026.10', commentJp: '編集中の本文', weightHistory: [{ value: 999 }] });
    assert.equal(h.state.initial.reportDate, '2026.10');
    assert.equal(h.state.initial.commentJp, '編集中の本文');
    assert.deepEqual(Array.from(h.state.initial.weightHistory), []);
    h.change({ ...h.bindings.reportDataRef.current, commentJp: '取得中に追記した本文' });
    h.requests[0].resolve([{ measuredAt: '2026-10-31', value: 450, label: '10/31' }]);
    await flush();
    assert.equal(h.state.initial.reportDate, '2026.10');
    assert.equal(h.state.initial.commentJp, '取得中に追記した本文');
    assert.equal(h.state.initial.weightHistory[0].value, 450);
});

test('連続した月変更は最後の取得だけ採用し、取得失敗で旧履歴を戻さない', async () => {
    const h = changeHarness();
    h.change({ reportDate: '2026.10', weightHistory: [{ value: 999 }] });
    h.change({ reportDate: '2026.09', weightHistory: [] });
    h.requests[1].resolve([{ measuredAt: '2026-09-30', value: 430, label: '9/30' }]);
    await flush();
    h.requests[0].resolve([{ measuredAt: '2026-10-31', value: 999, label: '10/31' }]);
    await flush();
    assert.equal(h.state.initial.reportDate, '2026.09');
    assert.equal(h.state.initial.weightHistory[0].value, 430);
    h.change({ reportDate: '2026.08', weightHistory: [{ value: 999 }] });
    h.requests[2].reject(new Error('取得失敗を模擬'));
    await flush();
    assert.deepEqual(Array.from(h.state.initial.weightHistory), []);
});




test('初回表示は取得済みの履歴を保持し、空にして再取得しない', () => {
    const h = changeHarness();
    h.bindings.reportDataRef.current = null;
    h.change({ reportDate: '2026.11', weightHistory: [{ measuredAt: '2026-11-20', value: 470 }] });
    assert.equal(h.requests.length, 0);
    assert.equal(h.bindings.reportDataRef.current.weightHistory[0].value, 470);
});

test('PDF印刷は連続する基準日変更の最後の履歴取得まで待つ', async () => {
    const state = { printed: 0, ready: 0 };
    let resolveFirst, resolveLast;
    const first = new Promise(resolve => { resolveFirst = resolve; });
    const last = new Promise(resolve => { resolveLast = resolve; });
    const pending = { current: first };
    const { printReportWhenReady } = loadFunctions('frontend/app/reports/[id]/page.tsx', ['printReportWhenReady'], {
        useCallback: callback => callback, weightHistoryRefreshRef: pending,
        waitForPrintReady: async () => { state.ready++; },
        document: { querySelector: () => ({}) }, window: { print: () => { state.printed++; } }
    });
    const printing = printReportWhenReady();
    await flush();
    assert.equal(state.printed, 0);
    pending.current = last;
    resolveFirst();
    await flush();
    assert.equal(state.printed, 0);
    pending.current = null;
    resolveLast();
    await printing;
    assert.equal(state.ready, 1);
    assert.equal(state.printed, 1);
});
