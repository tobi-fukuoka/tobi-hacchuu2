/* 東美発注 追加機能：発注期限・入荷チェック・注残・まとめて変更・設定の自動修正 */
'use strict';

/* ================= 設定の自動修正（1回だけ） ================= */
async function applyPatches() {
  const doneList = await kvGet('patches', []);
  const msgs = [];
  if (!doneList.includes('p20261201')) {
    const fix = async (name, f) => { const s = S.supMap.get(name); if (s && f(s)) { await put('suppliers', s); return true; } return false; };
    if (await fix('アムス', s => {
      let ch = false;
      if (s.freeLine === 25000) { s.freeLine = 12500; ch = true; }
      if (s.weeklyDow == null || s.weeklyDow === '') { s.weeklyDow = 5; s.weeklyTime = '11:00'; ch = true; }
      if (s.shippingNote && !s.shippingNote.startsWith('サービスデイのみ発注')) { s.shippingNote = 'サービスデイのみ発注（金曜出荷・下代12,500円以上で送料無料）。' + s.shippingNote; ch = true; }
      return ch;
    })) msgs.push('アムスの送料無料ラインを12,500円・発注期限を毎週金曜11:00に');
    if (await fix('名村', s => s.cutoff === '12:00' ? (s.cutoff = '11:00', true) : false)) msgs.push('名村の締切を11:00に');
    if (await fix('クサカベ', s => s.cutoff === '13:00' ? (s.cutoff = '12:00', true) : false)) msgs.push('クサカベの締切を12:00に');
    const aag = (S.bySup.get('ターレンス') || []).filter(p => /^AAG70/i.test(p.code || ''));
    if (aag.length && S.supMap.has('アムス')) {
      await moveProducts(aag, { supplier: 'アムス' });
      msgs.push(`アムステルダム アクリリックガッシュ70ml（${aag.length}件）をアムスに`);
    }
    doneList.push('p20261201'); await kvSet('patches', doneList);
  }
  if (msgs.length) setTimeout(() => toast('設定を更新しました：' + msgs.join('、'), 6000), 1500);
}

/* ================= まとめて変更 ================= */
async function moveProducts(list, ch) {
  const t = tx(['products', 'carts'], 'readwrite'); const st = t.objectStore('products');
  const moved = [];
  for (const p of list) {
    const np = { ...p };
    if (ch.supplier && ch.supplier !== p.supplier) { np.supplier = ch.supplier; np.dept = S.supMap.get(ch.supplier)?.dept || np.dept; }
    if ('rate' in ch) np.rate = ch.rate;
    if ('handled' in ch) np.handled = ch.handled;
    np.updatedAt = Date.now();
    st.put(stripP(np)); moved.push([p, np]);
  }
  await done(t);
  for (const [p, np] of moved) {
    // 発注中の数量も移す
    if (np.supplier !== p.supplier) {
      const from = cartOf(p.supplier); const it = from.get(p.id);
      if (it) { from.delete(p.id); cartOf(np.supplier).set(np.id, it); saveCart(p.supplier); saveCart(np.supplier); }
    }
    unindexProduct(p); S.products.push(np); indexProduct(np);
  }
  return moved.length;
}
function openBulkEdit() {
  const list = S.mFiltered;
  if (!list.length) { toast('対象の商品がありません'); return; }
  modal(`<h3>まとめて変更（${list.length.toLocaleString()}件）</h3>
    <div style="font-size:14px;color:#5c6470">今「商品マスタ」に表示されている商品すべてが対象です（仕入先・検索・絞り込みの結果）。</div>
    <div class="grid2" style="margin-top:12px">
      <div class="field"><label>仕入先</label><select id="be-sup"><option value="">変更しない</option>${S.suppliers.map(s => `<option>${esc(s.name)}</option>`).join('')}</select></div>
      <div class="field"><label>掛率</label><select id="be-rmode"><option value="">変更しない</option><option value="set">この値にする→</option><option value="clear">空欄に戻す（仕入先の掛率を使う）</option></select></div>
      <div class="field"><label>掛率の値</label><input id="be-rate" inputmode="decimal" placeholder="例 0.65"></div>
      <div class="field"><label>取扱中</label><select id="be-h"><option value="">変更しない</option><option value="1">印を付ける</option><option value="0">印を外す</option></select></div>
    </div>
    <div class="err" id="be-err"></div>
    <div class="acts"><button data-x="0">キャンセル</button><button class="primary" data-x="1">変更する</button></div>`, el => {
    $('[data-x="0"]', el).onclick = closeModal;
    $('[data-x="1"]', el).onclick = async () => {
      const ch = {}; const sup = $('#be-sup', el).value; if (sup) ch.supplier = sup;
      const rm = $('#be-rmode', el).value;
      if (rm === 'set') { const r = toNum($('#be-rate', el).value); if (!(r > 0 && r < 1.5)) { $('#be-err', el).textContent = '掛率の値を入れてください（例 0.65）'; return; } ch.rate = r; }
      if (rm === 'clear') ch.rate = null;
      const h = $('#be-h', el).value; if (h) ch.handled = h === '1';
      if (!Object.keys(ch).length) { $('#be-err', el).textContent = '変更する項目を選んでください'; return; }
      const desc = [ch.supplier && `仕入先→${ch.supplier}`, 'rate' in ch && (ch.rate == null ? '掛率→空欄' : `掛率→${ch.rate}`), 'handled' in ch && (ch.handled ? '取扱中を付ける' : '取扱中を外す')].filter(Boolean).join('、');
      if (!(await confirmBox(`${list.length.toLocaleString()}件の商品を変更します：\n${desc}\n\nよろしいですか？`, '変更する'))) return;
      const n = await moveProducts([...list], ch);
      toast(`${n.toLocaleString()}件を変更しました`); renderMasterSupSel(); filterMaster();
    };
  });
}

/* ================= 発注期限 ================= */
const DOW = ['日', '月', '火', '水', '木', '金', '土'];
function fmtDue(d) { return `${d.getMonth() + 1}/${d.getDate()}(${DOW[d.getDay()]})${d.getHours() === 23 && d.getMinutes() === 59 ? '' : ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')}`; }
function nextDue(s) {
  const now = new Date();
  if (s.dueDate) {
    const d = new Date(`${s.dueDate}T${s.dueTime || '23:59'}:00`);
    return { d, manual: true, memo: s.dueMemo || '' };
  }
  if (s.weeklyDow !== null && s.weeklyDow !== undefined && s.weeklyDow !== '') {
    const [hh, mm] = (s.weeklyTime || '23:59').split(':').map(Number);
    const last = s.lastOrderAt ? new Date(s.lastOrderAt) : null;
    for (let i = 0; i < 15; i++) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i, hh, mm);
      if (d.getDay() !== +s.weeklyDow || d < now) continue;
      const prev = new Date(d.getTime() - 7 * 86400000);
      if (last && last > prev) continue; // その回の分はもう発注済み
      return { d, manual: false, memo: s.dueMemo || '' };
    }
  }
  return null;
}
function dueClass(d) {
  const now = new Date(); const ms = d - now;
  if (ms < 0) return 'over';
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return 'today';
  if (ms < 2.5 * 86400000) return 'soon';
  return 'later';
}
function dueChipHTML(s) {
  const nd = nextDue(s); if (!nd) return '';
  const c = dueClass(nd.d);
  return `<small class="due due-${c}">${c === 'over' ? '期限切れ ' : '〆'}${fmtDue(nd.d)}</small>`;
}
function dueInfoHTML(s) {
  const nd = nextDue(s);
  const wk = (s.weeklyDow !== null && s.weeklyDow !== undefined && s.weeklyDow !== '') ? `毎週${DOW[s.weeklyDow]}曜 ${s.weeklyTime || ''}` : '';
  return `<span>発注期限 <b class="${nd ? 'due-t-' + dueClass(nd.d) : ''}">${nd ? fmtDue(nd.d) : '未設定'}</b>${nd && nd.memo ? `（${esc(nd.memo)}）` : ''}${wk && (!nd || nd.manual) ? `<small style="color:#8a919c">　${wk}</small>` : ''} <button class="small" id="btn-due">期限を設定</button></span>`;
}
function openDueForm(name) {
  const s = S.supMap.get(name); if (!s) return;
  const wk = s.weeklyDow !== null && s.weeklyDow !== undefined && s.weeklyDow !== '' ? String(s.weeklyDow) : '';
  modal(`<h3>発注期限　${esc(s.name)}</h3>
    <div style="font-size:14px;color:#5c6470">付箋の代わりです。「この日までに発注する」を入れておくと、仕入先のボタンに表示されます。発注を確定すると消えます。</div>
    <div class="grid2" style="margin-top:12px">
      <div class="field"><label>期限日</label><div class="inrow"><input type="date" id="du-date" value="${esc(s.dueDate || '')}"><button class="small" data-clr="du-date">クリア</button></div></div>
      <div class="field"><label>時刻（空欄＝その日中）</label><div class="inrow"><input type="time" id="du-time" value="${esc(s.dueTime || '')}"><button class="small" data-clr="du-time">クリア</button></div></div>
      <div class="field" style="grid-column:1/-1"><label>メモ（例：山田様 客注 12/10に間に合わせる）</label><input id="du-memo" value="${esc(s.dueMemo || '')}"></div>
    </div>
    <h3 style="margin-top:16px;font-size:15px">毎週の決まった期限</h3>
    <div style="font-size:13px;color:#5c6470">期限日が入っていないときは、毎週の期限を表示します（その週に発注を確定すると、次の週の期限に変わります）。</div>
    <div class="grid2" style="margin-top:8px">
      <div class="field"><label>曜日</label><select id="du-dow"><option value="">なし</option>${DOW.map((d, i) => `<option value="${i}" ${wk === String(i) ? 'selected' : ''}>${d}曜日</option>`).join('')}</select></div>
      <div class="field"><label>時刻</label><div class="inrow"><input type="time" id="du-wtime" value="${esc(s.weeklyTime || '')}"><button class="small" data-clr="du-wtime">クリア</button></div></div>
    </div>
    <div class="acts"><button class="danger" id="du-clear">期限日・メモを消して閉じる</button><span class="spacer"></span><button id="du-cancel">キャンセル</button><button class="primary" id="du-save">保存</button></div>`, el => {
    $('#du-cancel', el).onclick = closeModal;
    $$('[data-clr]', el).forEach(b => b.onclick = () => { const i = $('#' + b.dataset.clr, el); i.value = ''; i.defaultValue = ''; if (b.dataset.clr === 'du-date') { $('#du-time', el).value = ''; $('#du-memo', el).value = ''; } });
    $('#du-clear', el).onclick = async () => { s.dueDate = ''; s.dueTime = ''; s.dueMemo = ''; await put('suppliers', s); closeModal(); afterDueChange(); toast('期限日を消しました'); };
    $('#du-save', el).onclick = async () => {
      s.dueDate = $('#du-date', el).value; s.dueTime = $('#du-time', el).value; s.dueMemo = $('#du-memo', el).value.trim();
      const w = $('#du-dow', el).value; s.weeklyDow = w === '' ? null : +w; s.weeklyTime = $('#du-wtime', el).value;
      await put('suppliers', s); closeModal(); afterDueChange(); toast('発注期限を保存しました');
    };
  });
}
function afterDueChange() { if (S.page === 'order') { renderChips(); renderSupInfo(); } }
function openDueList() {
  const rows = S.suppliers.filter(s => s.active !== false).map(s => ({ s, nd: nextDue(s), t: cartTotals(s.name) }))
    .filter(x => x.nd || x.t.lines).sort((a, b) => (a.nd ? a.nd.d : Infinity) - (b.nd ? b.nd.d : Infinity));
  modal(`<h3>発注予定</h3>
    ${rows.length ? `<table class="t"><tr><th>期限</th><th>仕入先</th><th>メモ</th><th class="num">発注中</th></tr>
      ${rows.map(x => `<tr data-s="${esc(x.s.name)}" style="cursor:pointer"><td>${x.nd ? `<span class="due due-${dueClass(x.nd.d)}">${dueClass(x.nd.d) === 'over' ? '期限切れ ' : ''}${fmtDue(x.nd.d)}</span>` : '<span class="chk">期限なし</span>'}</td>
      <td>${esc(x.s.name)}<br><small class="chk">${x.s.dept === DEPTS[0] ? '画材' : '額縁等'}</small></td><td>${esc(x.nd?.memo || '')}</td><td class="num">${x.t.lines ? x.t.lines + '品目' : ''}</td></tr>`).join('')}</table>`
      : '<div class="empty">期限が設定された仕入先・発注中の商品はありません。<br>仕入先を選んで「期限を設定」から入れられます。</div>'}
    <div class="acts"><button class="primary" data-x="0">閉じる</button></div>`, el => {
    $('[data-x="0"]', el).onclick = closeModal;
    $$('tr[data-s]', el).forEach(tr => tr.onclick = () => { closeModal(); const s = S.supMap.get(tr.dataset.s); if (s && s.dept !== S.dept) { S.dept = s.dept; kvSet('lastDept', S.dept); renderDept(); } $('#q').value = ''; selectSupplier(tr.dataset.s); });
  });
}
async function onOrderConfirmed(sup) {
  const s = S.supMap.get(sup); if (!s) return;
  s.lastOrderAt = new Date().toISOString();
  if (s.dueDate) { s.dueDate = ''; s.dueTime = ''; s.dueMemo = ''; }
  await put('suppliers', s); renderChips(); renderSupInfo();
}

/* ================= 入荷チェック・注残 ================= */
const BO_POLICY = { '〇': '注残が残る', '○': '注残が残る', '△': '言ったら注残が残る', '×': '注残は残らない（再発注が必要）', '営': '営業に言ったら注残が残る' };
function policyText(sup) { const b = (S.supMap.get(sup)?.backorder || '').trim(); return b ? `${b}：${BO_POLICY[b] || b}` : '注残の扱い：未登録'; }
function orderRecvState(o) {
  const n = o.items.length; let chk = 0, bo = 0, ng = 0;
  for (const l of o.items) { if (l.recv) chk++; if (l.recv === 'bo' && !l.boDone) bo++; if (l.recv === 'ng' && !l.boDone) ng++; }
  return { n, chk, bo, ng };
}
function recvBadge(o) {
  const r = orderRecvState(o);
  if (!r.chk) return '<span class="badge b-sup">入荷未チェック</span>';
  const a = [];
  if (r.chk < r.n) a.push(`<span class="badge b-sup">未チェック${r.n - r.chk}</span>`);
  if (r.bo) a.push(`<span class="badge b-lot">注残${r.bo}</span>`);
  if (r.ng) a.push(`<span class="badge b-warn">要再発注${r.ng}</span>`);
  if (!a.length) a.push('<span class="badge b-ok">入荷済</span>');
  return a.join('');
}
const ETA_TBD = '未定';
const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
/* 入荷予定日の入力欄（日付＋「未定」チェック） */
function etaInputHTML(idx, v) {
  const a = idx == null ? 'data-eta' : `data-eta="${idx}"`, at = idx == null ? 'data-eta-tbd' : `data-eta-tbd="${idx}"`;
  const tbd = v === ETA_TBD;
  return `<span class="eta-in"><input type="date" ${a} value="${isDate(v) ? esc(v) : ''}" ${tbd ? 'disabled' : ''} style="width:150px;padding:4px"><label class="eta-tbd"><input type="checkbox" ${at} ${tbd ? 'checked' : ''}>未定</label><button type="button" class="small eta-clr" ${idx == null ? 'data-a="etaclr"' : `data-etaclr="${idx}"`} ${v ? '' : 'disabled'}>クリア</button></span>`;
}
function openRecvCheck(o) {
  const btn = (i, v, label, cur) => `<button class="small seg ${cur === v ? 'on-' + v : ''}" data-i="${i}" data-v="${v}">${label}</button>`;
  modal(`<h3>入荷チェック　${esc(o.supplier)}　${esc(o.no)}</h3>
    <div style="font-size:14px">${esc(o.date)} 発注・${o.items.length}品目　<span class="badge b-lot">${esc(policyText(o.supplier))}</span></div>
    <div style="margin:10px 0;font-size:14px;color:#5c6470">欠品した商品だけ「欠品・注残あり」か「欠品・注残なし」を押してください。それ以外の商品は、保存すると「入荷」になります。</div>
    <table class="t" id="rc-t"></table>
    <div class="acts"><button data-x="0">キャンセル</button><button class="primary" data-x="1">保存</button></div>`, el => {
    const work = o.items.map(l => ({ recv: l.recv === 'ok' ? '' : (l.recv || ''), boQty: l.boQty || null, eta: l.eta || '' }));
    const rowHTML = i => { const l = o.items[i]; const w = work[i]; return `<td>${esc(l.code)}</td><td>${esc(l.name)}${l.note ? `<br><span class="badge b-warn">${esc(l.note)}</span>` : ''}</td><td class="num">${l.qty}${esc(l.unit || '')}</td>
      <td style="white-space:nowrap">${btn(i, 'bo', '欠品・注残あり', w.recv)} ${btn(i, 'ng', '欠品・注残なし', w.recv)}
      ${w.recv === 'bo' || w.recv === 'ng' ? `<div style="margin-top:4px;font-size:13px">欠品数 <input type="number" inputmode="numeric" min="1" max="${l.qty}" data-bq="${i}" value="${w.boQty || l.qty}" style="width:64px;padding:4px"></div>` : ''}${w.recv === 'bo' ? `<div style="margin-top:4px;font-size:13px">入荷予定日 ${etaInputHTML(i, w.eta)}</div>` : ''}</td>`; };
    $('#rc-t', el).innerHTML = o.items.map((l, i) => `<tr data-r="${i}">${rowHTML(i)}</tr>`).join('');
    $('#rc-t', el).onclick = e => { const c = e.target.closest('button[data-etaclr]'); if (c) { const i = +c.dataset.etaclr; work[i].eta = ''; c.closest('tr').innerHTML = rowHTML(i); return; }
      const b = e.target.closest('button[data-v]'); if (!b) return; const i = +b.dataset.i; const w = work[i]; w.recv = w.recv === b.dataset.v ? '' : b.dataset.v; const tr = b.closest('tr'); tr.innerHTML = rowHTML(i); };
    $('#rc-t', el).onchange = e => { if (e.target.hasAttribute('data-eta-tbd')) { const i = +e.target.getAttribute('data-eta-tbd'); work[i].eta = e.target.checked ? ETA_TBD : ''; const tr = e.target.closest('tr'); tr.innerHTML = rowHTML(i); return; }
      if (e.target.dataset.eta != null) { const i = +e.target.dataset.eta; work[i].eta = e.target.value; const cb = e.target.closest('tr').querySelector('button[data-etaclr]'); if (cb) cb.disabled = !e.target.value; return; } const i = e.target.dataset.bq; if (i != null) work[+i].boQty = Math.max(1, Math.min(o.items[+i].qty, toNum(e.target.value) || o.items[+i].qty)); };
    $('[data-x="0"]', el).onclick = closeModal;
    $('[data-x="1"]', el).onclick = async () => {
      const now = new Date().toISOString();
      o.items.forEach((l, i) => {
        const w = work[i]; if (!w.recv) w.recv = 'ok';
        if (w.recv !== (l.recv || '')) { l.recv = w.recv; l.recvAt = w.recv ? now : null; l.boDone = null; l.boDoneAt = null; }
        l.boQty = (w.recv === 'bo' || w.recv === 'ng') ? (w.boQty || l.qty) : null;
        l.eta = w.recv === 'bo' ? (w.eta || null) : null;
      });
      await put('orders', o); closeModal(); renderHistory(); renderBoCount();
      const r = orderRecvState(o);
      toast(r.bo || r.ng ? `保存しました（注残${r.bo}件・要再発注${r.ng}件は「注残」タブで管理できます）` : '保存しました', 3500);
    };
  });
}
function boLines() {
  const out = [];
  for (const o of S.orders) o.items.forEach((l, i) => { if ((l.recv === 'bo' || l.recv === 'ng') && !l.boDone) out.push({ o, l, i }); });
  return out;
}
function renderBoCount() {
  const n = boLines().length; const b = $('#pages button[data-p="backorder"]');
  if (b) b.innerHTML = `注残${n ? `<span class="cnt" style="margin-left:4px">${n}</span>` : ''}`;
}
function renderBackorder() {
  const all = boLines();
  const sel = $('#bo-sup'); const cur = sel.value;
  const sups = [...new Set(all.map(x => x.o.supplier))];
  sel.innerHTML = '<option value="">全仕入先</option>' + sups.map(s => `<option ${s === cur ? 'selected' : ''}>${esc(s)}</option>`).join('');
  const list = all.filter(x => !cur || x.o.supplier === cur);
  const td = today();
  const ek = x => isDate(x.l.eta) ? '0' + x.l.eta : x.l.eta === ETA_TBD ? '1' : '2';
  const etaSort = (a, b) => ek(a) < ek(b) ? -1 : ek(a) > ek(b) ? 1 : (a.o.date < b.o.date ? -1 : 1);
  const wait = list.filter(x => x.l.recv === 'bo').sort(etaSort), need = list.filter(x => x.l.recv === 'ng');
  const etaSt = x => !isDate(x.l.eta) ? '' : x.l.eta < td ? 'eta-over' : x.l.eta === td ? 'eta-today' : '';
  const over = wait.filter(x => etaSt(x) === 'eta-over').length;
  const etaCell = x => { const e = x.l.eta || ''; const st = etaSt(x);
    return `<td style="white-space:nowrap"><div class="chk" style="font-size:12px">入荷予定日${st === 'eta-over' ? '<b style="color:var(--danger)">（過ぎています）</b>' : st === 'eta-today' ? '<b style="color:#d9480f">（今日）</b>' : ''}</div>${etaInputHTML(null, e)}</td>`; };
  const row = (x, kind) => `<tr data-o="${x.o.id}" data-i="${x.i}" class="${kind === 'bo' ? etaSt(x) : ''}"><td>${esc(x.o.supplier)}<br><small class="chk">${x.o.manual ? '<span class="badge b-fax">手書きFAX</span>' : esc(x.o.no)}・${esc(x.o.date)}</small></td>
    <td>${esc(x.l.code)}</td><td>${esc(x.l.name)}${x.l.note ? `<br><span class="badge b-warn">${esc(x.l.note)}</span>` : ''}</td><td class="num">${x.l.boQty || x.l.qty}${esc(x.l.unit || '')}</td>${kind === 'bo' ? etaCell(x) : ''}
    <td style="white-space:nowrap;text-align:right">${kind === 'bo'
      ? '<button class="small" data-a="arrived">入荷した</button> <button class="small" data-a="toNg">キャンセルになった</button>'
      : '<button class="small primary" data-a="reorder">発注中に入れる</button> <button class="small" data-a="unneeded">不要</button>'}${x.o.manual ? '<br><button class="small" data-a="mdel" style="margin-top:4px">登録を削除</button>' : ''}</td></tr>`;
  $('#bolist').innerHTML = `
    <div class="card"><h3>注残あり（メーカーが残してくれている・入荷待ち）　${wait.length}件${over ? `　<span class="due-over">予定日超過 ${over}件</span>` : ''}</h3><div class="chk" style="margin:-6px 0 8px">入荷予定日が近い順 →「未定」→ 未入力 の順に並んでいます。</div>
      ${wait.length ? `<table class="t">${wait.map(x => row(x, 'bo')).join('')}</table>` : '<div class="chk">ありません</div>'}</div>
    <div class="card"><h3>要再発注（注残が残らなかった）　${need.length}件</h3>
      ${need.length ? `<table class="t">${need.map(x => row(x, 'ng')).join('')}</table>` : '<div class="chk">ありません</div>'}</div>
    <div class="chk" style="margin:0 14px 14px">入荷チェックは「履歴」タブの各発注の「入荷チェック」から行います。アプリを使わず手書きFAXで注文した分は、上の「＋手書きFAXの注残を登録」から追加できます。</div>`;
}
async function onBoAction(btn) {
  const tr = btn.closest('tr'); const o = S.orders.find(x => x.id === +tr.dataset.o); const l = o.items[+tr.dataset.i];
  const a = btn.dataset.a; const now = new Date().toISOString();
  if (a === 'etaclr') { l.eta = null; await put('orders', o); renderBackorder(); toast('入荷予定日をクリアしました'); return; }
  if (a === 'mdel') { if (!(await confirmBox(`手書きFAXで登録した「${l.name}」を削除しますか？\n（間違えて登録したとき用です）`, '削除'))) return; await del('orders', o.id); S.orders = S.orders.filter(x => x !== o); renderBackorder(); renderBoCount(); return; }
  if (a === 'arrived') { l.boDone = 'arrived'; l.boDoneAt = now; }
  if (a === 'toNg') { l.recv = 'ng'; }
  if (a === 'unneeded') { if (!(await confirmBox(`「${l.name}」を再発注しないで一覧から消しますか？`, '消す'))) return; l.boDone = 'unneeded'; l.boDoneAt = now; }
  if (a === 'reorder') {
    const p = S.byId.get(l.pid);
    if (!p) { toast('この商品は商品マスタに見つかりません。商品を登録してから発注してください', 4000); return; }
    const c = cartOf(p.supplier); const it = c.get(p.id) || { qty: 0, note: '' };
    it.qty += (l.boQty || l.qty); if (l.note && !it.note) it.note = l.note; c.set(p.id, it); saveCart(p.supplier);
    l.boDone = 'reordered'; l.boDoneAt = now;
    toast(`${p.supplier} の発注中に追加しました（${l.boQty || l.qty}${l.unit || ''}）`);
  }
  await put('orders', o); renderBackorder(); renderBoCount();
}

async function onBoEta(inp) {
  const tr = inp.closest('tr'); const o = S.orders.find(x => x.id === +tr.dataset.o); if (!o) return;
  const l = o.items[+tr.dataset.i];
  if (inp.hasAttribute('data-eta-tbd')) l.eta = inp.checked ? ETA_TBD : null; else l.eta = inp.value || null;
  await put('orders', o); renderBackorder();
  toast(l.eta === ETA_TBD ? '入荷予定日を「未定」にしました' : l.eta ? `入荷予定日を ${l.eta} にしました` : '入荷予定日を消しました');
}

/* ================= 手書きFAXの注残を手入力 ================= */
function openManualBo() {
  const OTHER = '__other__';
  const supOpts = S.suppliers.filter(s => s.active !== false).map(s => `<option value="${esc(s.name)}">${esc(s.name)}</option>`).join('');
  const cur = $('#bo-sup').value;
  modal(`<h3>手書きFAXの注残を登録</h3>
    <div class="field"><label>仕入先</label><select id="mb-sup"><option value="">選んでください</option>${supOpts}<option value="${OTHER}">その他（手入力）</option></select>
      <input id="mb-sup2" placeholder="仕入先名を入力" style="display:none;margin-top:6px"></div>
    <div class="field"><label>商品をマスタから探す（品番・JAN・商品名）</label><input id="mb-q" placeholder="例：AAG70 / 4901… / 名前の一部" autocomplete="off"><div class="mbo-res" id="mb-res" style="display:none"></div></div>
    <div class="field"><label>品番</label><input id="mb-code"></div>
    <div class="field"><label>商品名 <span class="err">*</span></label><input id="mb-name"></div>
    <div class="inrow"><div class="field" style="flex:1"><label>数量 <span class="err">*</span></label><input id="mb-qty" type="number" inputmode="numeric" min="1" value="1"></div>
      <div class="field" style="width:90px"><label>単位</label><input id="mb-unit" value="個"></div>
      <div class="field" style="flex:1"><label>発注日</label><input id="mb-date" type="date" value="${today()}"></div></div>
    <div class="field"><label>区分</label><div class="seg2"><button data-k="bo" class="on">注残あり（入荷待ち）</button><button data-k="ng">要再発注</button></div></div>
    <div class="field" id="mb-eta-f"><label>入荷予定日（分かれば）</label><span class="eta-in"><input id="mb-eta" type="date" style="flex:1"><label class="eta-tbd"><input type="checkbox" id="mb-eta-tbd">未定</label><button type="button" class="small eta-clr" id="mb-eta-clr">クリア</button></span></div>
    <div class="field"><label>備考（客注・お客様名・入荷予定など）</label><input id="mb-note"></div>
    <div class="acts"><button data-x="0">キャンセル</button><button class="primary" data-x="1">登録</button></div>`, el => {
    let pid = null, kind = 'bo';
    const supSel = $('#mb-sup', el), sup2 = $('#mb-sup2', el), q = $('#mb-q', el), res = $('#mb-res', el);
    if (cur && S.supMap.has(cur)) supSel.value = cur;
    supSel.onchange = () => { sup2.style.display = supSel.value === OTHER ? '' : 'none'; if (supSel.value === OTHER) sup2.focus(); doSearch(); };
    let found = [];
    const doSearch = () => {
      const t = q.value.trim(); if (!t) { res.style.display = 'none'; return; }
      const sn = supSel.value && supSel.value !== OTHER ? supSel.value : null;
      const j = normJan(t);
      let pool = sn ? (S.bySup.get(sn) || []) : S.products;
      found = (j && S.byJan.get(j)) ? [...S.byJan.get(j)] : searchProducts(pool, t);
      if (sn) found = found.filter(p => p.supplier === sn);
      found = found.slice(0, 30);
      res.style.display = '';
      res.innerHTML = found.length ? found.map((p, i) => `<button data-pi="${i}"><b>${esc(p.code || '')}</b>　${esc(p.name)}<br><small class="chk">${esc(p.supplier)}${p.maker && p.maker !== p.supplier ? '・' + esc(p.maker) : ''}${p.jan ? '・' + esc(p.jan) : ''}</small></button>`).join('')
        : '<div class="chk" style="padding:8px 10px">見つかりません。下の品番・商品名に直接入力してください。</div>';
    };
    let tm; q.oninput = () => { clearTimeout(tm); tm = setTimeout(doSearch, 200); };
    res.onclick = e => {
      const b = e.target.closest('button[data-pi]'); if (!b) return; const p = found[+b.dataset.pi];
      pid = p.id; $('#mb-code', el).value = p.code || ''; $('#mb-name', el).value = p.name; $('#mb-unit', el).value = p.unit || '個';
      if (!supSel.value || supSel.value === OTHER) { if (S.supMap.has(p.supplier)) { supSel.value = p.supplier; sup2.style.display = 'none'; } }
      res.style.display = 'none'; q.value = '';
      toast('商品を入れました');
    };
    ['#mb-code', '#mb-name'].forEach(s => $(s, el).oninput = () => { pid = null; });
    $$('.seg2 button', el).forEach(b => b.onclick = () => { kind = b.dataset.k; $$('.seg2 button', el).forEach(x => x.classList.toggle('on', x === b)); $('#mb-eta-f', el).style.display = kind === 'bo' ? '' : 'none'; });
    $('#mb-eta-clr', el).onclick = () => { const d = $('#mb-eta', el); d.value = ''; d.disabled = false; $('#mb-eta-tbd', el).checked = false; };
    $('#mb-eta-tbd', el).onchange = e => { const d = $('#mb-eta', el); d.disabled = e.target.checked; if (e.target.checked) d.value = ''; };
    $('[data-x="0"]', el).onclick = closeModal;
    $('[data-x="1"]', el).onclick = async () => {
      const supplier = supSel.value === OTHER ? sup2.value.trim() : supSel.value;
      const name = $('#mb-name', el).value.trim(); const qty = Math.floor(toNum($('#mb-qty', el).value));
      if (!supplier) { toast('仕入先を選んでください'); return; }
      if (!name) { toast('商品名を入力してください'); return; }
      if (!(qty > 0)) { toast('数量を入力してください'); return; }
      const now = new Date().toISOString();
      const o = { manual: true, no: '手書きFAX', date: $('#mb-date', el).value || today(), createdAt: now, supplier, dept: S.supMap.get(supplier)?.dept || S.dept, staff: '',
        items: [{ pid, code: $('#mb-code', el).value.trim(), name, qty, unit: $('#mb-unit', el).value.trim() || '個', note: $('#mb-note', el).value.trim(), recv: kind, recvAt: now, boQty: qty, eta: kind === 'bo' ? ($('#mb-eta-tbd', el).checked ? ETA_TBD : ($('#mb-eta', el).value || null)) : null }] };
      o.id = await put('orders', o); S.orders.unshift(o);
      closeModal(); renderBackorder(); renderBoCount();
      toast(`「${name}」を${kind === 'bo' ? '注残あり' : '要再発注'}に登録しました`);
    };
  });
}

/* ================= アプリの更新確認 ================= */
async function serverVersion() {
  const r = await fetch('app.js?v=' + Date.now(), { cache: 'no-store' });
  if (!r.ok) throw new Error('サーバーに接続できません');
  const m = (await r.text()).match(/APP_VERSION = '([\d.]+)'/);
  return m ? m[1] : null;
}
async function forceUpdate() {
  try { const regs = await navigator.serviceWorker?.getRegistrations?.() || []; for (const r of regs) await r.unregister(); } catch (e) { }
  try { for (const k of await caches.keys()) await caches.delete(k); } catch (e) { }
  location.reload();
}
async function checkUpdateQuiet() {
  if (!navigator.onLine) return;
  try {
    const v = await serverVersion();
    if (v && v !== APP_VERSION) {
      if ($('#modal').classList.contains('on')) { toast(`新しい版（${v}）があります。「設定」→「最新版を確認する」から更新できます`, 6000); return; }
      modal(`<h3>新しい版があります</h3><div>今の版：${APP_VERSION}　→　新しい版：${esc(v)}</div>
        <div style="margin-top:8px;font-size:14px;color:#5c6470">「更新する」を押すと、新しい版を読み込み直します。商品マスタ・発注履歴・発注中のデータは消えません。</div>
        <div class="acts"><button data-x="0">あとで</button><button class="primary" data-x="1">更新する</button></div>`, el => {
        $('[data-x="0"]', el).onclick = closeModal; $('[data-x="1"]', el).onclick = forceUpdate;
      });
    }
  } catch (e) { }
}
async function checkUpdateManual() {
  const el = $('#s-upd-msg'); el.textContent = '確認中…';
  try {
    const v = await serverVersion();
    if (v === APP_VERSION) el.textContent = `最新の版です（${APP_VERSION}）。`;
    else { el.innerHTML = `サーバーの版：${esc(v || '不明')}（このiPad：${APP_VERSION}）`; if (await confirmBox(`新しい版（${v}）を読み込み直しますか？\nデータは消えません。`, '更新する')) forceUpdate(); }
  } catch (e) { el.textContent = 'インターネットにつながっていないため確認できません。'; }
}


/* iPad: キーボードを閉じた後などに画面がずれて、タップ位置が合わなくなるのを防ぐ */
(function fixViewportShift() {
  const reset = () => { if (window.scrollY || window.scrollX || document.documentElement.scrollTop || document.body.scrollTop) { window.scrollTo(0, 0); document.documentElement.scrollTop = 0; document.body.scrollTop = 0; } };
  document.addEventListener('focusout', () => setTimeout(reset, 60));
  window.addEventListener('scroll', () => { if (!document.activeElement || !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) reset(); }, { passive: true });
  if (window.visualViewport) visualViewport.addEventListener('resize', () => setTimeout(reset, 60));
  window.addEventListener('orientationchange', () => setTimeout(reset, 300));
})();
boot().then(() => setTimeout(checkUpdateQuiet, 2500)).catch(e => { console.error(e); $('#loading-msg').innerHTML = `<span class="err">起動できませんでした：${esc(e.message || e)}</span>`; });
