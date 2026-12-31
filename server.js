// Arena Kanoa — sistema de reservas (quadras e eventos) com PIX.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const L = require('./logic');
const mp = require('./mp');
const avisos = require('./notify');
const { open } = require('./db');

const PORT = Number(process.env.PORT || 3000);
const BASE_URL = (process.env.BASE_URL || '').replace(/\/$/, '');
// endereço do painel: fica escondido (o /admin antigo responde "não encontrado")
const PAINEL = (process.env.ADMIN_PATH || '/kanoa-adm-9x4q7').replace(/\/$/, '');
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const EXPORT_TOKEN = process.env.EXPORT_TOKEN || '';
const SITE_ORIGIN = process.env.SITE_ORIGIN || 'https://arenakanoa.com.br';

let db;

// ---------- utilidades ----------
const agoraISO = () => new Date().toISOString();
const uid = () => crypto.randomUUID();

function send(res, status, body, headers = {}) {
  const isObj = typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(status, {
    'Content-Type': isObj ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(isObj ? JSON.stringify(body) : body);
}
const erro = (res, status, msg) => send(res, status, { erro: msg });

async function lerJSON(req) {
  let raw = '';
  for await (const c of req) { raw += c; if (raw.length > 1e6) throw new Error('corpo grande demais'); }
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { throw Object.assign(new Error('JSON inválido'), { status: 400 }); }
}

const MIME = { '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.css': 'text/css', '.js': 'text/javascript', '.ico': 'image/x-icon', '.mp4': 'video/mp4', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json' };
function estatico(res, arquivo, req) {
  const p = path.join(__dirname, 'public', arquivo);
  if (!p.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(p) || !fs.statSync(p).isFile()) return send(res, 404, 'Não encontrado');
  const ext = path.extname(p);
  const tamanho = fs.statSync(p).size;
  const cab = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': ext === '.html' || ext === '.json' ? 'no-cache' : 'public, max-age=86400', 'Accept-Ranges': 'bytes' };
  // vídeos: responde a pedidos parciais (Range) para o navegador conseguir avançar/tocar
  const range = req && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (range && (range[1] || range[2])) {
    let ini = range[1] ? Number(range[1]) : tamanho - Number(range[2]);
    let fim = range[1] && range[2] ? Number(range[2]) : tamanho - 1;
    ini = Math.max(0, ini); fim = Math.min(fim, tamanho - 1);
    if (ini > fim) { res.writeHead(416, { 'Content-Range': `bytes */${tamanho}` }); return res.end(); }
    res.writeHead(206, { ...cab, 'Content-Range': `bytes ${ini}-${fim}/${tamanho}`, 'Content-Length': fim - ini + 1 });
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(p, { start: ini, end: fim }).pipe(res);
  }
  res.writeHead(200, { ...cab, 'Content-Length': tamanho });
  if (req && req.method === 'HEAD') return res.end();
  fs.createReadStream(p).pipe(res);
}

// trava simples para evitar duas reservas simultâneas no mesmo horário (instância única)
let fila = Promise.resolve();
const exclusivo = (fn) => { const p = fila.then(fn, fn); fila = p.catch(() => {}); return p; };

// limite de pedidos por IP
const tentativas = new Map();
function limitado(ip, max = 12, janelaMs = 3600e3) {
  const agora = Date.now();
  const lista = (tentativas.get(ip) || []).filter((t) => agora - t < janelaMs);
  lista.push(agora);
  tentativas.set(ip, lista);
  return lista.length > max;
}
// contador leve por janela fixa (para rotas públicas que podem receber muitos pedidos)
const contadores = new Map();
function contar(chave, max, janelaMs) {
  const agora = Date.now();
  let c = contadores.get(chave);
  if (!c || agora - c.ini > janelaMs) { c = { ini: agora, n: 0 }; contadores.set(chave, c); }
  c.n++;
  return c.n > max;
}
const bloqueadoAte = new Map();
// senhas erradas por usuário: só contam as dos últimos 30 minutos (erros antigos não se somam)
const falhasUsu = new Map();
function somaFalha(id) { const ag = Date.now(); const l = (falhasUsu.get(id) || []).filter((t) => ag - t < 1800e3); l.push(ag); falhasUsu.set(id, l); return l.length; }
setInterval(() => {
  const agora = Date.now();
  for (const [k, c] of contadores) if (agora - c.ini > 3600e3) contadores.delete(k);
  for (const [k, l] of tentativas) if (!l.length || agora - l[l.length - 1] > 3 * 3600e3) tentativas.delete(k);
  for (const [k, t] of bloqueadoAte) if (t < agora) bloqueadoAte.delete(k);
}, 600e3).unref();
// IP real do cliente: o Render fica atrás do Cloudflare, que preenche True-Client-IP / CF-Connecting-IP.
// O X-Forwarded-For pode ser inventado pelo cliente, então só vale o último salto (o que o proxy acrescentou).
const ipDe = (req) => {
  const h = req.headers;
  // só o último endereço do X-Forwarded-For (é o que o proxy do Render acrescenta); True-Client-IP/CF-Connecting-IP
  // podem ser inventados por quem faz a requisição e serviam para driblar o limite de tentativas de senha
  const xff = String(h['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
  return xff.length ? xff[xff.length - 1] : (req.socket.remoteAddress || '');
};
// segura horários: no máximo 2 reservas aguardando PIX por telefone ao mesmo tempo
// quem gera 3 PIX pelo site e não paga nenhum (em até 24h) fica 24h sem poder reservar: pelo aparelho ou pelo telefone
const TEL_DONOS = ['67999711303', '67996535463', '67998158150', '67998471313'];
async function checaBloqueio(telefone, disp) {
  const dig = String(telefone || '').replace(/\D/g, '').slice(-11);
  if (TEL_DONOS.includes(dig)) return;
  const agora = agoraISO(); const desde = new Date(Date.now() - 48 * 3600e3).toISOString();
  const rs = await db.all("SELECT id, grupo, telefone, disp, criado FROM reservas WHERE origem = 'site' AND status = 'pendente' AND pago_em IS NULL AND expira_em < $1 AND criado >= $2", [agora, desde]);
  const meus = {}; for (const r of rs) { const mesmo = (disp && r.disp === disp) || (dig.length >= 10 && String(r.telefone || '').replace(/\D/g, '').slice(-11) === dig); if (mesmo) meus[r.grupo || r.id] = r.criado; }
  const t = Object.values(meus).map((x) => Date.parse(x)).sort((a, b) => a - b);
  let ate = 0; for (let i = 2; i < t.length; i++) if (t[i] - t[i - 2] <= 24 * 3600e3) ate = Math.max(ate, t[i] + 24 * 3600e3);
  if (ate > Date.now()) {
    const h = new Date(ate).toLocaleString('pt-BR', { timeZone: 'America/Campo_Grande', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    throw Object.assign(new Error(`Foram gerados 3 PIX sem pagamento nas últimas 24 horas. Por segurança, novas reservas por aqui ficam bloqueadas até ${h}. Se precisar, chame a gente no WhatsApp.`), { status: 429, codigo: 'bloqueado' });
  }
}
async function checaPendentes(telefone) {
  const dig = String(telefone || '').replace(/\D/g, '').slice(-11);
  const agora = agoraISO();
  const ps = await db.all("SELECT id, grupo, telefone FROM reservas WHERE status = 'pendente' AND origem = 'site' AND expira_em > $1", [agora]);
  const grupos = new Set(ps.filter((r) => String(r.telefone || '').replace(/\D/g, '').slice(-11) === dig).map((r) => r.grupo || r.id));
  if (grupos.size >= 2) throw Object.assign(new Error('Você já tem reservas aguardando o PIX. Pague ou espere elas expirarem antes de fazer outra.'), { status: 429 });
}

// ---------- avisos (WhatsApp) ----------
async function lerAvisos() {
  const row = await db.get('SELECT valor FROM config WHERE chave = $1', ['avisos']);
  try { return row ? JSON.parse(row.valor) : []; } catch { return []; }
}

// ---------- config ----------
async function cfg() {
  const row = await db.get('SELECT valor FROM config WHERE chave = $1', ['arena']);
  const salvo = row ? JSON.parse(row.valor) : {};
  // as durações vêm sempre do código (o painel não edita isso, mas salvava uma cópia antiga junto)
  // eventos abertos por 1 ano (a cópia salva antiga tinha 90 dias)
  return { ...L.DEFAULTS, ...salvo, diasAntecedencia: Math.max(Number(salvo.diasAntecedencia) || 0, L.DEFAULTS.diasAntecedencia), duracoes: L.DEFAULTS.duracoes, precos: { ...L.DEFAULTS.precos, ...(salvo.precos || {}) } };
}
async function salvarCfg(novo) {
  const json = JSON.stringify(novo);
  const r = await db.run('UPDATE config SET valor = $1 WHERE chave = $2', [json, 'arena']);
  if (!r.changes) await db.run('INSERT INTO config (chave, valor) VALUES ($1, $2)', ['arena', json]);
}

async function reservasEntre(de, ate) {
  return db.all('SELECT * FROM reservas WHERE data >= $1 AND data <= $2 ORDER BY data, inicio', [de, ate]);
}

// partes do PIX dividido que o site pode mostrar (sem dados de pagamento de terceiros além do link)
function partesPublicas(r) {
  const ps = Array.isArray(r.partes) ? r.partes : (() => { try { return JSON.parse(r.partes || 'null'); } catch { return null; } })();
  if (!Array.isArray(ps)) return undefined;
  return { prazo: ps[0] && ps[0].prazo || null, porPessoa: ps.find((x) => x.pessoas) ? L.round2(ps.find((x) => x.pessoas).valor / ps.find((x) => x.pessoas).pessoas) : null,
    lista: ps.map((x, i) => ({ i, nome: x.nome, pessoas: x.pessoas, valor: x.valor, status: x.status === 'isento' ? 'pago' : x.status, restante: !!x.restante, de: x.de || undefined, deI: x.deI || undefined,
      copia: x.restante && x.status === 'pendente' ? x.copia || null : undefined, qr: x.restante && x.status === 'pendente' ? x.qr || null : undefined })) };
}
const publica = (r) => ({
  id: r.id, tipo: r.tipo, data: r.data, inicio: r.inicio, fim: r.fim, quadras: r.quadras, quadrasNum: r.quadras_num, espaco: r.espaco,
  resp: r.resp, esporte: r.esporte || undefined, segundoDe: r.segundo_de || undefined, valor: r.valor, valorPix: r.valor_pix, status: r.status, expiraEm: r.expira_em, pagoEm: r.pago_em, painel: r.origem === 'admin' || undefined,
  copia: r.status === 'pendente' ? r.pix_copia : undefined,
  qr: r.status === 'pendente' ? r.pix_qr : undefined,
  partes: r.partes ? partesPublicas(r) : undefined,
});

// ---------- pagamento ----------
async function aplicarPagamento(r, pg) {
  if (!pg || pg.status !== 'approved') return r;
  if (r.status === 'confirmada' || r.status === 'conflito') return r;
  return exclusivo(async () => {
    const c = await cfg();
    const atual = await db.get('SELECT * FROM reservas WHERE id = $1', [r.id]);
    if (atual.status === 'confirmada' || atual.status === 'conflito') return atual;
    const agora = agoraISO();
    let livre = true;
    let quadrasNum = atual.quadras_num;
    if (!L.ativa(atual, agora)) {
      // o prazo venceu antes do PIX: só confirma se o horário continua livre
      const outras = (await reservasEntre(atual.data, atual.data)).filter((x) => x.id !== atual.id);
      if (atual.tipo === 'evento') livre = L.eventoDisponivel(c, atual.data, atual.espaco, outras, agora);
      else {
        const oc = L.ocupacaoDoDia(c, atual.data, outras, agora);
        const qs = oc.quadrasBloqueadas ? null : L.escolherQuadras(c, oc, L.toMin(atual.inicio), L.toMin(atual.fim), atual.quadras);
        livre = !!qs;
        if (qs) quadrasNum = qs.join(',');
      }
    }
    const status = livre ? 'confirmada' : 'conflito';
    if (livre && quadrasNum && atual.quadras_num && quadrasNum !== atual.quadras_num) await registrar(atual.id, { nome: 'Sistema' }, `PIX pago depois do prazo: passou da Quadra ${String(atual.quadras_num).replace(',', ' e ')} para a Quadra ${quadrasNum.replace(',', ' e ')}`);
    const obs = livre ? atual.obs : `${atual.obs ? atual.obs + ' | ' : ''}PIX pago depois do prazo e o horário já tinha sido ocupado: devolver ou remarcar.`;
    await db.run('UPDATE reservas SET status = $1, pago_em = $2, obs = $3, quadras_num = $4 WHERE id = $5', [status, pg.pagoEm || agora, obs, quadrasNum || null, atual.id]);
    // pagou o PIX único antigo depois de dividir: o valor todo entrou, então todas as partes ficam pagas
    { const ps = lerPartes(atual); if (ps && ps.some((x) => !quitada(x))) { ps.forEach((x) => { if (!quitada(x)) Object.assign(x, { status: 'pago', pagoEm: pg.pagoEm || agora, copia: null, qr: null }); }); await db.run('UPDATE reservas SET partes = $1 WHERE id = $2', [JSON.stringify(ps), atual.id]); } }
    console.log(`[pagamento] reserva ${atual.id} -> ${status}`);
    if (atual.grupo) await db.run('UPDATE reservas SET status = $1, pago_em = $2 WHERE grupo = $3 AND id <> $4', [status, pg.pagoEm || agora, atual.grupo, atual.id]);
    const final = await db.get('SELECT * FROM reservas WHERE id = $1', [atual.id]);
    if (final && final.tipo === 'fixo') avisos.avisarFixo(final, await db.all('SELECT * FROM reservas WHERE grupo = $1 ORDER BY data, inicio', [final.grupo]), status === 'conflito' ? 'conflito' : 'pago');
    else if (final && (final.origem === 'site' || final.cobranca)) avisos.avisarReserva(await comNumero(await resumoGrupo(final)), status === 'conflito' ? 'conflito' : 'pago');
    if (final && status === 'confirmada') {
      const doGrupo = final.grupo ? await db.all('SELECT * FROM reservas WHERE grupo = $1', [final.grupo]) : [final];
      for (const x of doGrupo) await avisarFixosDoEvento(x).catch((e) => console.error('[aviso fixo]', e.message));
    }
    return final;
  });
}

// ---------- PIX devolvido (estornado) no Mercado Pago ----------
const ESTORNO = ['refunded', 'charged_back'];
const MP_EU = { nome: 'Mercado Pago' };
async function aplicarEstorno(r, pg) {
  if (!pg || !r || r.mp_payment_id !== pg.id) return;
  return exclusivo(async () => {
    const atual = await db.get('SELECT * FROM reservas WHERE id = $1', [r.id]);
    if (!atual) return;
    if (ESTORNO.includes(pg.status)) {
      if (!['confirmada', 'conflito'].includes(atual.status)) return;
      const nota = pg.status === 'charged_back' ? 'PIX contestado no banco (chargeback): reserva cancelada' : 'PIX devolvido no Mercado Pago: reserva cancelada';
      const ids = atual.grupo ? (await db.all('SELECT id FROM reservas WHERE grupo = $1', [atual.grupo])).map((x) => x.id) : [atual.id];
      for (const id of ids) {
        const x = await db.get('SELECT obs FROM reservas WHERE id = $1', [id]);
        await db.run("UPDATE reservas SET status = 'cancelada', obs = $1 WHERE id = $2", [x && x.obs ? `${x.obs} | ${nota}` : nota, id]);
        await registrar(id, MP_EU, pg.status === 'charged_back' ? 'PIX contestado: reserva cancelada e horário liberado' : 'PIX devolvido: reserva cancelada e horário liberado');
      }
      console.log(`[estorno] reserva ${atual.id} cancelada (${pg.status})`);
      const final = await resumoGrupo(await db.get('SELECT * FROM reservas WHERE id = $1', [atual.id]));
      avisos.enviar(avisos.textoEstorno(final, pg.status, pg.valor)).catch(() => {});
    } else if (pg.status === 'approved' && pg.devolvido > 0 && !(atual.historico || '').includes(`devolução parcial de ${reais(pg.devolvido)}`)) {
      // devolução de parte do valor: a reserva continua, só registra e avisa
      await registrar(atual.id, MP_EU, `devolução parcial de ${reais(pg.devolvido)} (reserva mantida)`);
      avisos.enviar(avisos.textoEstorno(await resumoGrupo(atual), 'parcial', pg.devolvido)).catch(() => {});
    }
  });
}
async function aplicarEstornoSaldo(evId, pg) {
  return exclusivo(async () => {
    const sal = await lerSaldos();
    const s = sal[evId];
    if (!s || s.status !== 'pago' || !ESTORNO.includes(pg.status)) return;
    s.status = 'estornado'; await salvarSaldos(sal);
    const ev = await db.get('SELECT * FROM reservas WHERE id = $1', [evId]);
    if (!ev) return;
    await db.run('UPDATE reservas SET valor_pix = $1 WHERE id = $2', [L.round2(Math.max(0, Number(ev.valor_pix) - Number(s.valor))), evId]);
    await registrar(evId, MP_EU, `PIX do restante (${reais(s.valor)}) devolvido: evento mantido, falta receber`);
    avisos.enviar(avisos.textoEstorno(await resumoGrupo(ev), 'saldo', s.valor)).catch(() => {});
  });
}
// confere de tempos em tempos as reservas pagas pelo site que ainda vão acontecer (pega devoluções sem aviso do MP)
async function verificarEstornos() {
  if (mp.modo() !== 'mp') return;
  const hoje = L.agoraLocal().data;
  const rs = await db.all("SELECT * FROM reservas WHERE origem = 'site' AND status IN ('confirmada', 'conflito') AND data >= $1 AND mp_payment_id IS NOT NULL AND (grupo IS NULL OR grupo = id)", [hoje]);
  const limite = Date.now() - 30 * 60e3;
  for (const r of rs) {
    if (r.checado_em && Date.parse(r.checado_em) > limite) continue;
    await db.run('UPDATE reservas SET checado_em = $1 WHERE id = $2', [agoraISO(), r.id]);
    try { const pg = await mp.consultar(r.mp_payment_id); if (pg && pg.ref === r.id) await aplicarEstorno(r, pg); } catch (e) { console.error('[estorno consulta]', e.message); }
  }
  const sal = await lerSaldos();
  for (const [evId, s] of Object.entries(sal)) {
    if (s.status !== 'pago' || !s.pixId || (s.checado && Date.parse(s.checado) > limite)) continue;
    const ev = await db.get('SELECT data FROM reservas WHERE id = $1', [evId]);
    if (!ev || ev.data < hoje) continue;
    try { const pg = await mp.consultar(s.pixId); if (pg) await aplicarEstornoSaldo(evId, pg); } catch (e) { console.error('[estorno saldo]', e.message); }
    const s2 = await lerSaldos(); if (s2[evId]) { s2[evId].checado = agoraISO(); await salvarSaldos(s2); }
  }
}

async function checarNoMP(r) {
  if (!r.mp_payment_id || r.status !== 'pendente') return r;
  const ultima = r.checado_em ? Date.parse(r.checado_em) : 0;
  if (Date.now() - ultima < 8000) return r;
  await db.run('UPDATE reservas SET checado_em = $1 WHERE id = $2', [agoraISO(), r.id]);
  try {
    const pg = await mp.consultar(r.mp_payment_id);
    if (pg && pg.ref === r.id) return aplicarPagamento(r, pg);
  } catch (e) { console.error('[mp consulta]', e.message); }
  return r;
}


// ---------- fixo mensal pelo site ----------
async function cotacaoFixo(c, mes, itens) {
  if (!L.mesesFixo(c).includes(mes)) throw Object.assign(new Error(L.mesesFixo(c).length ? 'Esse mês não está aberto para fixo.' : 'O aluguel fixo mensal pelo site começa em janeiro de 2027.'), { status: 400 });
  const rs = await reservasEntre(`${mes}-01`, `${mes}-31`);
  try { return L.cotarFixo(c, mes, itens, rs, agoraISO()); } catch (e) { throw Object.assign(e, { status: 400 }); }
}
async function criarFixoSite(body, ip) {
  const c = await cfg();
  const nome = String(body.nome || '').trim().slice(0, 80);
  const telefone = String(body.telefone || '').replace(/[^\d+() -]/g, '').slice(0, 30);
  if (nome.length < 3) throw Object.assign(new Error('Informe seu nome.'), { status: 400 });
  if (telefone.replace(/\D/g, '').length < 10) throw Object.assign(new Error('Informe um telefone com DDD.'), { status: 400 });
  if (limitado(ip)) throw Object.assign(new Error('Muitas tentativas. Tente de novo mais tarde.'), { status: 429 });
  await checaBloqueio(telefone, body.disp);
  await checaPendentes(telefone);
  return exclusivo(async () => {
    const cot = await cotacaoFixo(c, String(body.mes || ''), body.itens);
    if (!cot.linhas.length || cot.total <= 0) throw Object.assign(new Error('Nenhuma data livre nesse horário. Escolha outro horário.'), { status: 409 });
    const agora = agoraISO();
    const grupo = uid();
    const hold = mp.modo() === 'manual' ? (Number(c.holdManualMin) || 180) : c.holdMin;
    const expira = new Date(Date.now() + hold * 60e3).toISOString();
    const vh = cot.valorHora;
    const linhas = cot.linhas.sort((a, z) => a.data.localeCompare(z.data) || a.inicio.localeCompare(z.inicio));
    const [y, m] = cot.mes.split('-');
    const resumo = cot.itens.map((it) => `${it.nomeDia} ${it.inicio}-${it.fim} (${it.quadras} quadra${it.quadras > 1 ? 's' : ''})`).join('; ');
    // dividir o mês com a galera: cada pagador recebe o PIX da sua parte (quem reserva é a 1ª linha)
    let partes = null;
    if (body.dividir && typeof body.dividir === 'object') {
      const N = Math.floor(Number(body.dividir.jogadores) || 0);
      if (N < 2 || N > 20) throw Object.assign(new Error('Para dividir, informe de 2 a 20 pessoas.'), { status: 400 });
      const ps = (Array.isArray(body.dividir.partes) ? body.dividir.partes : []).slice(0, 20).map((x, k) => {
        let n = String(x.nome || '').trim(); if (k === 0 && !n.toLowerCase().startsWith(nome.toLowerCase())) n = nome;
        const nomes = (Array.isArray(x.nomes) ? x.nomes : []).map((v) => String(v || '').trim().slice(0, 40)).filter(Boolean).slice(0, 20);
        return { nome: n.slice(0, 120), pessoas: Math.max(1, Math.floor(Number(x.pessoas) || 1)), ...(nomes.length ? { nomes } : {}) };
      });
      const soma = ps.reduce((t, x) => t + x.pessoas, 0);
      if (ps.length >= 2) {
        if (soma !== N) throw Object.assign(new Error(`Os pagadores somam ${soma} pessoa${soma === 1 ? '' : 's'}, mas são ${N}. Confira.`), { status: 400 });
        const vals = L.rateio(cot.total, ps.map((x) => x.pessoas));
        partes = ps.map((x, k) => ({ ...x, valor: vals[k], status: 'pendente' }));
      }
    }
    const pix = partes ? { id: 'partes', copia: null, qrBase64: null, teste: mp.modoTeste() } : await mp.criarPix({
      reservaId: grupo, valor: cot.total, descricao: `Arena Kanoa - fixo mensal ${m}/${y}`, nome,
      email: process.env.PIX_EMAIL_PADRAO || 'reservas@arenakanoa.com.br', expiraEm: new Date(expira),
      notificationUrl: BASE_URL ? `${BASE_URL}/webhooks/mp` : undefined,
    });
    for (let i = 0; i < linhas.length; i++) {
      const l = linhas[i];
      const mestre = i === 0;
      const id = mestre ? grupo : uid();
      const valor = L.round2(((L.toMin(l.fim) - L.toMin(l.inicio)) / 60) * l.quadras * vh);
      await db.run(
        `INSERT INTO reservas (id, tipo, data, inicio, fim, quadras, espaco, resp, telefone, email, valor, valor_pix, status, origem,
          mp_payment_id, pix_copia, pix_qr, expira_em, obs, criado, quadras_num, grupo)
         VALUES ($1,'fixo',$2,$3,$4,$5,NULL,$6,$7,NULL,$8,$9,'pendente','site',$10,$11,$12,$13,$14,$15,$16,$17)`,
        [id, l.data, l.inicio, l.fim, l.quadras, nome, telefone, valor, mestre && !partes ? cot.total : 0, pix.id,
          mestre ? (pix.copia || null) : null, mestre ? (pix.qrBase64 || null) : null, expira, `Fixo mensal ${m}/${y}: ${resumo}`, agora, l.quadras_num, grupo],
      );
    }
    if (partes) {
      await db.run('UPDATE reservas SET partes = $1, obs = $2 WHERE id = $3', [JSON.stringify(partes), `Fixo mensal ${m}/${y}: ${resumo} | dividido entre ${partes.reduce((t, x) => t + x.pessoas, 0)} pessoas`, grupo]);
      const ps2 = await gerarPixPartesSemTrava(grupo);
      const mestreP = await db.get('SELECT * FROM reservas WHERE id = $1', [grupo]);
      return { ...(await publicaFixo(mestreP)), copia: ps2[0].copia || null, qr: ps2[0].qr || null, valorPix: ps2[0].valor, teste: pix.teste };
    }
    const mestre = await db.get('SELECT * FROM reservas WHERE id = $1', [grupo]);
    if (mp.modo() === 'manual') avisos.avisarFixo(mestre, await db.all('SELECT * FROM reservas WHERE grupo = $1 ORDER BY data, inicio', [grupo]), 'aguardando');
    return { ...(await publicaFixo(mestre)), teste: pix.teste };
  });
}
async function publicaFixo(r) {
  const out = publica(r);
  if (r.grupo) {
    const rows = await db.all('SELECT data, inicio, fim, quadras, quadras_num, valor FROM reservas WHERE grupo = $1 ORDER BY data, inicio', [r.grupo]);
    out.valor = L.round2(rows.reduce((a, x) => a + Number(x.valor || 0), 0));
    out.fixo = { datas: rows.map((x) => ({ data: x.data, inicio: x.inicio, fim: x.fim, quadras: x.quadras, quadrasNum: x.quadras_num })), obs: r.obs };
  }
  return out;
}
// evento da Arena Completa confirmado num dia com fixo: avisa para devolver ou remarcar
async function avisarFixosDoEvento(ev) {
  if (!ev || ev.tipo !== 'evento' || ev.espaco !== 'arena') return;
  const c = await cfg();
  const agora = agoraISO();
  const rs = (await reservasEntre(ev.data, ev.data)).filter((x) => ['fixo', 'quadra'].includes(x.tipo) && L.ativa(x, agora));
  const w = L.diaSemana(ev.data);
  const doPainel = (c.fixos || []).filter((f) => f.dias.includes(w) && !(c.fixosCancelados || []).includes(`${ev.data}|${f.id}`));
  // fixo do painel (sem cobrança) não tem o que devolver: já sai da agenda nesse dia e o aviso diz só para avisar o grupo
  if (doPainel.length) {
    const set = new Set(c.fixosCancelados || []); doPainel.forEach((f) => set.add(`${ev.data}|${f.id}`));
    await salvarCfg({ ...c, fixosCancelados: [...set].sort() });
  }
  if (rs.length || doPainel.length) avisos.avisarFixosAfetados(ev, rs, doPainel);
}


// ---------- promoção (pacote de datas) ----------
async function criarPromoSite(c, pr, body, ip) {
  const nome = String(body.nome || '').trim().slice(0, 80);
  const telefone = String(body.telefone || '').replace(/[^\d+() -]/g, '').slice(0, 30);
  const obs = String(body.obs || '').trim().slice(0, 400);
  if (nome.length < 3) throw Object.assign(new Error('Informe seu nome.'), { status: 400 });
  if (telefone.replace(/\D/g, '').length < 10) throw Object.assign(new Error('Informe um telefone com DDD.'), { status: 400 });
  if (limitado(ip)) throw Object.assign(new Error('Muitas tentativas. Tente de novo mais tarde.'), { status: 429 });
  await checaBloqueio(telefone, body.disp);
  await checaPendentes(telefone);
  return exclusivo(async () => {
    const agora = agoraISO();
    const datas = [...pr.datas].sort();
    const todas = await reservasEntre(datas[0], datas[datas.length - 1]);
    if (!datas.every((d) => L.eventoDisponivel(c, d, pr.espaco, todas, agora))) throw Object.assign(new Error(pr.dupla ? 'Um dos dois dias acabou de ser reservado. Escolha de novo.' : 'Essa promoção não está mais disponível.'), { status: 409 });
    const grupo = uid();
    const sinal = body.pagarTotal ? pr.valor : L.round2(pr.valor * (Number(c.sinalEventoPct) || 100) / 100);
    const hold = mp.modo() === 'manual' ? (Number(c.holdManualMin) || 180) : c.holdMin;
    const expira = new Date(Date.now() + hold * 60e3).toISOString();
    const pix = await mp.criarPix({
      reservaId: grupo, valor: sinal, descricao: `Arena Kanoa - ${pr.titulo} (${datas.map((d) => d.slice(8) + '/' + d.slice(5, 7)).join(' e ')})${body.pagarTotal ? '' : ' - sinal'}`, nome,
      email: process.env.PIX_EMAIL_PADRAO || 'reservas@arenakanoa.com.br', expiraEm: new Date(expira),
      notificationUrl: BASE_URL ? `${BASE_URL}/webhooks/mp` : undefined,
    });
    const porDia = L.round2(pr.valor / datas.length);
    const valorDia = (d) => (pr.valores && pr.valores[d] != null ? pr.valores[d] : porDia);
    for (let i = 0; i < datas.length; i++) {
      const mestre = i === 0;
      await db.run(
        `INSERT INTO reservas (id, tipo, data, inicio, fim, quadras, espaco, resp, telefone, email, valor, valor_pix, status, origem,
          mp_payment_id, pix_copia, pix_qr, expira_em, obs, criado, quadras_num, grupo)
         VALUES ($1,'evento',$2,NULL,NULL,0,$3,$4,$5,NULL,$6,$7,'pendente','site',$8,$9,$10,$11,$12,$13,NULL,$14)`,
        [mestre ? grupo : uid(), datas[i], pr.espaco, nome, telefone, valorDia(datas[i]), mestre ? sinal : 0, pix.id,
          mestre ? (pix.copia || null) : null, mestre ? (pix.qrBase64 || null) : null, expira, `${pr.titulo}${obs ? ' · ' + obs : ''}`, agora, grupo],
      );
    }
    const mestre = await db.get('SELECT * FROM reservas WHERE id = $1', [grupo]);
    if (mp.modo() === 'manual') avisos.avisarReserva(await resumoGrupo(mestre), 'aguardando');
    return { ...(await publicaFixo(mestre)), teste: pix.teste };
  });
}
// junta as datas de um pacote para o aviso: valor total e "24 e 25/12"
// ---------- número interno da reserva (nº 1, 2, 3…) ----------
// entra quando a reserva é de verdade: feita pelo painel, paga, ou com alguma parte do PIX da galera paga.
// tentativa do site que expirou sem pagar não ganha número. Reserva do mesmo pacote (grupo) divide o número.
let numerando = Promise.resolve();
function numerar() {
  numerando = numerando.then(async () => {
    const rows = await db.all(`SELECT id, grupo, origem, status, tipo, cobranca, pago_em, partes, criado FROM reservas
      WHERE numero IS NULL AND status IN ('confirmada','pendente') AND (tipo IN ('quadra','evento','fixo') OR (tipo = 'bloqueio' AND cobranca = 'pre'))
      ORDER BY criado, id`);
    if (!rows.length) return;
    const mx = await db.get('SELECT MAX(numero) AS n FROM reservas');
    let n = Number(mx && mx.n) || 0;
    const porGrupo = {};
    for (const r of rows) {
      const real = r.origem !== 'site' || r.status === 'confirmada' || r.pago_em || (lerPartes(r) || []).some((x) => x.status === 'pago');
      if (!real) continue;
      let num = null;
      if (r.grupo) {
        if (porGrupo[r.grupo]) num = porGrupo[r.grupo];
        else { const g = await db.get('SELECT numero FROM reservas WHERE grupo = $1 AND numero IS NOT NULL LIMIT 1', [r.grupo]); if (g) num = g.numero; }
      }
      if (!num) num = ++n;
      if (r.grupo) porGrupo[r.grupo] = num;
      await db.run('UPDATE reservas SET numero = $1 WHERE id = $2 AND numero IS NULL', [num, r.id]);
    }
  }).catch((e) => console.error('[numerar]', e.message));
  return numerando;
}
async function comNumero(r) {
  if (!r || !r.id) return r;
  await numerar();
  const x = await db.get('SELECT numero FROM reservas WHERE id = $1', [r.id]);
  return { ...r, numero: (x && x.numero) || r.numero || null };
}
setTimeout(() => numerar(), 3000);
setInterval(() => numerar(), 120e3).unref();

async function resumoGrupo(r) {
  if (!r || !r.grupo) return r;
  const rows = await db.all('SELECT data, valor FROM reservas WHERE grupo = $1 ORDER BY data', [r.grupo]);
  return { ...r, valor: L.round2(rows.reduce((a, x) => a + Number(x.valor || 0), 0)), datasTxt: rows.map((x) => x.data.slice(8) + '/' + x.data.slice(5, 7)).join(' e ') };
}


// ---------- renovação automática do fixo mensal ----------
// No último dia do fixo, segura o mês seguinte (mesmos dias e horários) e cria um link de pagamento
// que vale até 48 horas antes do primeiro dia. Pagou: renova. Não pagou: os horários voltam a ficar livres.
const BASE_PUB = (BASE_URL || 'https://reservas.arenakanoa.com.br').replace(/\/$/, '');
async function lerRenov() { const row = await db.get('SELECT valor FROM config WHERE chave = $1', ['renovacoes']); try { return row ? JSON.parse(row.valor) : {}; } catch { return {}; } }
async function salvarRenov(v) { const json = JSON.stringify(v); const r = await db.run('UPDATE config SET valor = $1 WHERE chave = $2', [json, 'renovacoes']); if (!r.changes) await db.run('INSERT INTO config (chave, valor) VALUES ($1, $2)', ['renovacoes', json]); }
const fmtAte = (iso) => new Date(iso).toLocaleString('pt-BR', { timeZone: 'America/Campo_Grande', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).replace(',', ' às');
async function verificarRenovacoes() {
  const c = await cfg();
  const hoje = L.agoraLocal().data;
  const ren = await lerRenov();
  let mudou = false;
  const grupos = await db.all("SELECT grupo, MAX(data) AS ult FROM reservas WHERE tipo = 'fixo' AND status = 'confirmada' AND grupo IS NOT NULL GROUP BY grupo");
  for (const g of grupos) {
    if (ren[g.grupo] || g.ult > hoje) continue;
    const rows = await db.all('SELECT * FROM reservas WHERE grupo = $1 ORDER BY data, inicio', [g.grupo]);
    const m0 = rows.find((r) => Number(r.valor_pix) > 0) || rows[0];
    const vistos = new Set(); const itens = [];
    for (const r of rows) { const it = { dia: L.diaSemana(r.data), inicio: r.inicio, fim: r.fim, quadras: r.quadras }; const k = JSON.stringify(it); if (!vistos.has(k)) { vistos.add(k); itens.push(it); } }
    const [y, m] = g.ult.slice(0, 7).split('-').map(Number);
    const mes = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
    let cot;
    try { cot = L.cotarFixo(c, mes, itens, await reservasEntre(`${mes}-01`, `${mes}-31`), agoraISO()); } catch (e) { console.error('[renovação]', e.message); ren[g.grupo] = { erro: e.message }; mudou = true; continue; }
    if (!cot.linhas.length) { ren[g.grupo] = { semDatas: true }; mudou = true; continue; }
    const linhas = cot.linhas.sort((a, z) => a.data.localeCompare(z.data) || a.inicio.localeCompare(z.inicio));
    const primeiro = Date.parse(`${linhas[0].data}T${linhas[0].inicio}:00-04:00`);
    let expira = primeiro - 48 * 3600e3;
    if (expira < Date.now() + 12 * 3600e3) expira = Math.min(primeiro - 2 * 3600e3, Date.now() + 24 * 3600e3);
    const expiraISO = new Date(expira).toISOString();
    const novo = uid(); const agora = agoraISO();
    const resumo = cot.itens.map((it) => `${it.nomeDia} ${it.inicio}-${it.fim} (${it.quadras} quadra${it.quadras > 1 ? 's' : ''})`).join('; ');
    // fixo que era dividido: a renovação já vem dividida com as mesmas pessoas (quem reservou pode mudar na página de pagamento)
    const antigo = rows.find((r) => r.id === g.grupo) || m0;
    const ps0 = (lerPartes(antigo) || []).filter((x) => !x.restante).map((x) => ({ nome: x.nome, pessoas: Number(x.pessoas) || 1, ...(x.nomes ? { nomes: x.nomes } : {}) }));
    const dividida = ps0.length >= 2;
    let pix = {};
    if (dividida) pix = { id: 'partes' };
    else try {
      pix = await mp.criarPix({ reservaId: novo, valor: cot.total, descricao: `Arena Kanoa - renovação do fixo ${mes.slice(5)}/${mes.slice(0, 4)}`, nome: m0.resp,
        email: process.env.PIX_EMAIL_PADRAO || 'reservas@arenakanoa.com.br', expiraEm: new Date(expiraISO), notificationUrl: BASE_URL ? `${BASE_URL}/webhooks/mp` : undefined });
    } catch (e) { console.error('[renovação pix]', e.message); continue; }
    for (let i = 0; i < linhas.length; i++) {
      const l = linhas[i]; const mestre = i === 0;
      const valor = L.round2(((L.toMin(l.fim) - L.toMin(l.inicio)) / 60) * l.quadras * cot.valorHora);
      await db.run(
        `INSERT INTO reservas (id, tipo, data, inicio, fim, quadras, espaco, resp, telefone, email, valor, valor_pix, status, origem,
          mp_payment_id, pix_copia, pix_qr, expira_em, obs, criado, quadras_num, grupo)
         VALUES ($1,'fixo',$2,$3,$4,$5,NULL,$6,$7,NULL,$8,$9,'pendente','site',$10,$11,$12,$13,$14,$15,$16,$17)`,
        [mestre ? novo : uid(), l.data, l.inicio, l.fim, l.quadras, m0.resp, m0.telefone, valor, mestre && !dividida ? cot.total : 0, pix.id || null,
          mestre ? (pix.copia || null) : null, mestre ? (pix.qrBase64 || null) : null, expiraISO, `Renovação do fixo ${mes.slice(5)}/${mes.slice(0, 4)}: ${resumo}`, agora, l.quadras_num, novo],
      );
    }
    if ((c.quemJoga || {})[g.grupo]) { const c2 = await cfg(); await salvarCfg({ ...c2, quemJoga: { ...(c2.quemJoga || {}), [novo]: c2.quemJoga[g.grupo] } }); }
    if (dividida) {
      const vals = L.rateio(cot.total, ps0.map((x) => x.pessoas));
      const ps = ps0.map((x, k) => ({ ...x, valor: vals[k], status: 'pendente', ...(k === 0 ? { renov: true } : {}) }));
      await db.run('UPDATE reservas SET partes = $1 WHERE id = $2', [JSON.stringify(ps), novo]);
      await gerarPixPartesSemTrava(novo);
    }
    ren[g.grupo] = { novo, mes, expira: expiraISO }; mudou = true;
    const mestre = await db.get('SELECT * FROM reservas WHERE id = $1', [novo]);
    const novos = await db.all('SELECT * FROM reservas WHERE grupo = $1 ORDER BY data, inicio', [novo]);
    avisos.enviar(avisos.textoRenovacao(mestre, novos, `${BASE_PUB}/pagar/${novo}`, fmtAte(expiraISO))).catch(() => {});
    console.log(`[renovação] fixo ${g.grupo} -> ${novo} (${mes})`);
  }
  // renovação vencida sem pagamento: avisa uma vez
  const agora = agoraISO();
  for (const [antigo, info] of Object.entries(ren)) {
    if (!info.novo || info.fim) continue;
    const mestre = await db.get('SELECT * FROM reservas WHERE id = $1', [info.novo]);
    if (!mestre) { info.fim = 'sumiu'; mudou = true; continue; }
    if (mestre.status === 'confirmada' || mestre.status === 'conflito') { info.fim = 'pago'; mudou = true; continue; }
    if (mestre.status === 'cancelada' || (mestre.status === 'pendente' && !L.ativa(mestre, agora))) {
      info.fim = 'expirou'; mudou = true;
      const rows = await db.all('SELECT * FROM reservas WHERE grupo = $1 ORDER BY data, inicio', [info.novo]);
      if (rows.length) avisos.enviar(avisos.textoNaoRenovou(mestre, rows)).catch(() => {});
    }
  }
  if (mudou) await salvarRenov(ren);
}


// ---------- restante do evento (80%) ----------
// 24 horas antes do evento, gera um PIX do restante e manda o link no WhatsApp da Arena para encaminhar ao cliente.
async function lerSaldos() { const row = await db.get('SELECT valor FROM config WHERE chave = $1', ['saldos']); try { return row ? JSON.parse(row.valor) : {}; } catch { return {}; } }
async function salvarSaldos(v) { const json = JSON.stringify(v); const r = await db.run('UPDATE config SET valor = $1 WHERE chave = $2', [json, 'saldos']); if (!r.changes) await db.run('INSERT INTO config (chave, valor) VALUES ($1, $2)', ['saldos', json]); }
async function verificarSaldos() {
  const hoje = L.agoraLocal().data;
  const sal = await lerSaldos();
  let mudou = false;
  const evs = await db.all("SELECT * FROM reservas WHERE tipo = 'evento' AND status = 'confirmada' AND (origem = 'site' OR cobranca = 'sinal') AND valor_pix > 0 AND data >= $1 AND data <= $2", [hoje, L.addDias(hoje, 2)]);
  for (const ev of evs) {
    if (sal[ev.id]) continue;
    const r = await resumoGrupo(ev);
    const primeiro = r.grupo ? (await db.get('SELECT MIN(data) AS d FROM reservas WHERE grupo = $1', [r.grupo])).d : r.data;
    const inicioEv = Date.parse(`${primeiro}T08:00:00-04:00`);
    if (Date.now() < inicioEv - 24 * 3600e3) continue;
    const restante = L.round2(Number(r.valor) - Number(ev.valor_pix));
    if (restante <= 0.009) { sal[ev.id] = { status: 'pago', valor: 0 }; mudou = true; continue; }
    const expira = new Date(Date.parse(`${primeiro}T23:59:00-04:00`)).toISOString();
    let pix;
    try {
      pix = await mp.criarPix({ reservaId: `saldo-${ev.id}`, valor: restante, descricao: `Arena Kanoa - restante do evento ${primeiro.slice(8)}/${primeiro.slice(5, 7)}`, nome: ev.resp,
        email: process.env.PIX_EMAIL_PADRAO || 'reservas@arenakanoa.com.br', expiraEm: new Date(expira), notificationUrl: BASE_URL ? `${BASE_URL}/webhooks/mp` : undefined });
    } catch (e) { console.error('[saldo pix]', e.message); continue; }
    sal[ev.id] = { status: 'pendente', valor: restante, pixId: pix.id, copia: pix.copia || null, qr: pix.qrBase64 || null, expira, criado: agoraISO() };
    mudou = true;
    avisos.enviar(avisos.textoSaldo(r, restante, `${BASE_PUB}/saldo/${ev.id}`)).catch(() => {});
    console.log(`[saldo] evento ${ev.id}: link do restante ${restante}`);
  }
  if (mudou) await salvarSaldos(sal);
}
async function aplicarSaldo(evId, pagoEm) {
  return exclusivo(async () => {
    const sal = await lerSaldos();
    const s = sal[evId];
    if (!s || s.status === 'pago') return s;
    s.status = 'pago'; s.pagoEm = pagoEm || agoraISO();
    await salvarSaldos(sal);
    const ev = await db.get('SELECT * FROM reservas WHERE id = $1', [evId]);
    if (ev) {
      await db.run('UPDATE reservas SET valor_pix = $1, obs = $2 WHERE id = $3', [L.round2(Number(ev.valor_pix) + Number(s.valor)), `${ev.obs ? ev.obs + ' | ' : ''}Restante de ${s.valor.toFixed(2)} pago por PIX`, evId]);
      avisos.enviar(`💰 *Restante do evento pago ✅*\n${ev.resp} · ${ev.telefone}\n${ev.espaco === 'arena' ? 'Arena Completa' : 'Quiosque'} · ${ev.data.slice(8)}/${ev.data.slice(5, 7)}\nValor: ${Number(s.valor).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}`).catch(() => {});
    }
    return s;
  });
}
async function publicaSaldo(evId) {
  const sal = await lerSaldos();
  const s = sal[evId];
  const ev = await db.get('SELECT * FROM reservas WHERE id = $1', [evId]);
  if (!s || !ev) return null;
  if (s.status === 'pendente' && s.pixId && mp.modo() === 'mp') {
    try { const pg = await mp.consultar(s.pixId); if (pg && pg.status === 'approved') { await aplicarSaldo(evId, pg.pagoEm); s.status = 'pago'; } } catch {}
  }
  const base = await publicaFixo(ev);
  const vencido = s.status === 'pendente' && s.expira < agoraISO();
  return { ...base, saldo: true, valorPix: s.valor, copia: s.status === 'pendente' ? s.copia : undefined, qr: s.status === 'pendente' ? s.qr : undefined,
    expiraEm: s.expira, status: s.status === 'pago' ? 'confirmada' : vencido ? 'expirada' : 'pendente', resp: undefined };
}

// ---------- 2º dia emendado (Arena Completa) ----------
async function duplaValida(c, a, b, agora) {
  if (![a, b].every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))) return null;
  if (L.addDias(a, 1) !== b && L.addDias(a, -1) !== b) return null;
  if (L.validaData(c, a) || L.validaData(c, b) || L.promoDoDia(c, a, 'arena') || L.promoDoDia(c, b, 'arena')) return null;
  const ds = [a, b].sort(); const todas = await reservasEntre(ds[0], ds[1]);
  if (!ds.every((d) => L.eventoDisponivel(c, d, 'arena', todas, agora))) return null;
  const p = L.precoDupla(c, a, b);
  return { ...p, datas: ds, sinal: L.round2(p.valor * (Number(c.sinalEventoPct) || 100) / 100) };
}
// só quem tem o link da própria reserva (id) consegue o desconto, e só para o dia colado nela
async function segundoDiaDe(c, id, agora) {
  const o = await db.get('SELECT * FROM reservas WHERE id = $1', [id]);
  if (!o || o.tipo !== 'evento' || o.espaco !== 'arena' || !['confirmada', 'pendente'].includes(o.status) || o.segundo_de || o.grupo) return null;
  if (o.status === 'pendente' && o.expira_em && o.expira_em < agora && o.origem === 'site') return null;
  const ja = await db.get("SELECT id FROM reservas WHERE segundo_de = $1 AND status IN ('confirmada','pendente')", [id]);
  if (ja) return null;
  const hoje = L.agoraLocal().data;
  const dias = [];
  for (const n of [-1, 1]) {
    const d = L.addDias(o.data, n);
    if (d < hoje || L.validaData(c, d) || L.promoDoDia(c, d, 'arena')) continue;
    const rs = await reservasEntre(d, d);
    if (!L.eventoDisponivel(c, d, 'arena', rs, agora)) continue;
    const p = L.precoSegundoDia(c, o.data, d);
    dias.push({ data: d, valor: p.valor, sinal: L.round2(p.valor * (Number(c.sinalEventoPct) || 100) / 100), troca: p.troca, cheio: p.cheioB, cheioOrigem: p.cheioA, descOrigem: p.descA });
  }
  return { origem: o, dias };
}

// ---------- criação de reserva pelo site ----------
async function criarReservaSite(body, ip) {
  if (body.tipo === 'fixo') return criarFixoSite(body, ip);
  const c = await cfg();
  if (body.tipo === 'evento') { const pr = L.promoDoDia(c, String(body.data || ''), body.espaco === 'quiosque' ? 'quiosque' : 'arena'); if (pr) return criarPromoSite(c, pr, body, ip); }
  if (body.tipo === 'evento' && body.espaco === 'arena' && body.dataExtra) {
    const d = await duplaValida(c, String(body.data || ''), String(body.dataExtra), agoraISO());
    if (!d) throw Object.assign(new Error('Esses dois dias não estão mais livres juntos. Escolha de novo.'), { status: 409 });
    return criarPromoSite(c, { titulo: 'Arena Completa · 2 dias (2º dia com desconto)', espaco: 'arena', datas: d.datas, valor: d.valor, valores: d.valores, dupla: true }, body, ip);
  }
  const tipo = body.tipo === 'evento' ? 'evento' : 'quadra';
  const data = String(body.data || '');
  const nome = String(body.nome || '').trim().slice(0, 80);
  const telefone = String(body.telefone || '').replace(/[^\d+() -]/g, '').slice(0, 30);
  const email = String(body.email || '').trim().slice(0, 120);
  const obs = String(body.obs || '').trim().slice(0, 400);
  const errData = L.validaData(c, data);
  if (errData) throw Object.assign(new Error(errData), { status: 400 });
  if (nome.length < 3) throw Object.assign(new Error('Informe seu nome.'), { status: 400 });
  if (telefone.replace(/\D/g, '').length < 10) throw Object.assign(new Error('Informe um telefone com DDD.'), { status: 400 });
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw Object.assign(new Error('E-mail inválido.'), { status: 400 });
  if (limitado(ip)) throw Object.assign(new Error('Muitas tentativas. Tente de novo mais tarde.'), { status: 429 });
  await checaBloqueio(telefone, body.disp);
  await checaPendentes(telefone);

  return exclusivo(async () => {
    const agora = agoraISO();
    const doDia = await reservasEntre(data, data);
    let r = { id: uid(), tipo, data, resp: nome, telefone, email, obs, status: 'pendente', origem: 'site', criado: agora };

    if (tipo === 'quadra') {
      if (data > L.addDias(L.agoraLocal().data, c.diasAntecedenciaQuadra || 30)) throw Object.assign(new Error(`Quadra avulsa só pode ser reservada para os próximos ${c.diasAntecedenciaQuadra || 30} dias.`), { status: 400 });
      const dur = Number(body.dur);
      const quadras = Number(body.quadras);
      if (!c.duracoes.includes(dur)) throw Object.assign(new Error('Duração inválida.'), { status: 400 });
      if (![1, 2].includes(quadras) || quadras > c.totalQuadras) throw Object.assign(new Error('Número de quadras inválido.'), { status: 400 });
      const livres = L.horariosQuadra(c, data, dur, quadras, doDia, agora);
      if (!livres.includes(body.inicio)) throw Object.assign(new Error('Esse horário acabou de ser ocupado. Escolha outro.'), { status: 409 });
      r = { ...r, inicio: body.inicio, fim: L.toHHMM(L.toMin(body.inicio) + dur), quadras, valor: L.precoQuadra(c, quadras, dur, data) };
      const ocDia = L.ocupacaoDoDia(c, data, doDia, agora);
      let qs = L.escolherQuadras(c, ocDia, L.toMin(r.inicio), L.toMin(r.fim), quadras);
      // o cliente escolheu uma quadra específica: reserva exatamente ela (ou avisa que foi ocupada)
      const pedida = Number(body.quadra);
      if (quadras === 1 && [1, 2].includes(pedida) && pedida <= c.totalQuadras) {
        if (!L.quadrasLivresLista(ocDia.ocup, L.toMin(r.inicio), L.toMin(r.fim)).includes(pedida)) throw Object.assign(new Error(`A Quadra ${pedida} acabou de ser ocupada nesse horário. Escolha outro.`), { status: 409 });
        qs = [pedida];
      }
      if (!qs) throw Object.assign(new Error('Esse horário acabou de ser ocupado. Escolha outro.'), { status: 409 });
      if (!L.ESPORTES[body.esporte]) throw Object.assign(new Error('Escolha o esporte que vocês vão jogar.'), { status: 400 });
      const esporte = body.esporte;
      const regra = L.regraEsporte(ocDia, L.toMin(r.inicio), L.toMin(r.fim), esporte, qs);
      if (regra.bloqueio) throw Object.assign(new Error(regra.msg), { status: 409, codigo: 'esporte_bloqueado' });
      if (regra.aviso && !body.confirmaEsporte) throw Object.assign(new Error(regra.msg), { status: 409, codigo: 'esporte_aviso' });
      r.esporte = esporte;
      r.quadras_num = qs.join(',');
      r.valor_pix = r.valor;
      // dividir o pagamento: cada pagador (quem reservou primeiro) recebe o seu PIX
      if (body.dividir && typeof body.dividir === 'object') {
        const N = Math.floor(Number(body.dividir.jogadores) || 0);
        if (N < 2 || N > 20) throw Object.assign(new Error('Para dividir, informe de 2 a 20 jogadores.'), { status: 400 });
        const ps = (Array.isArray(body.dividir.partes) ? body.dividir.partes : []).slice(0, 20).map((x, k) => {
          // a 1ª linha é sempre de quem reserva (pode ter mais gente junto: "Fulano e Ciclano")
          let n = String(x.nome || '').trim(); if (k === 0 && !n.toLowerCase().startsWith(nome.toLowerCase())) n = nome;
          const nomes = (Array.isArray(x.nomes) ? x.nomes : []).map((y) => String(y || '').trim().slice(0, 40)).filter(Boolean).slice(0, 20);
          return { nome: n.slice(0, 120), pessoas: Math.max(1, Math.floor(Number(x.pessoas) || 1)), ...(nomes.length ? { nomes } : {}) };
        });
        if (ps.length < 2 || ps.some((x) => x.nome.length < 2)) throw Object.assign(new Error('Coloque o nome de cada pagador.'), { status: 400 });
        const soma = ps.reduce((t, x) => t + x.pessoas, 0);
        if (soma !== N) throw Object.assign(new Error(`Os pagadores somam ${soma} pessoa${soma === 1 ? '' : 's'}, mas são ${N} jogando. Confira.`), { status: 400 });
        const vals = L.rateio(r.valor, ps.map((x) => x.pessoas));
        r.partes = ps.map((x, k) => ({ nome: x.nome, pessoas: x.pessoas, ...(x.nomes ? { nomes: x.nomes } : {}), valor: vals[k], status: 'pendente' }));
        r.valor = L.round2(r.partes.reduce((t, x) => t + x.valor, 0)); r.valor_pix = 0;
        r.obs = `Dividido entre ${N} jogadores · ${reais(L.round2(r.valor / N))} por pessoa`;
      }
    } else {
      const espaco = body.espaco === 'quiosque' ? 'quiosque' : 'arena';
      if (!L.eventoDisponivel(c, data, espaco, doDia, agora)) throw Object.assign(new Error('Essa data não está mais disponível para evento.'), { status: 409 });
      let valor = L.precoEvento(c, data, espaco);
      if (espaco === 'arena' && body.segundoDe) {
        const sd = await segundoDiaDe(c, String(body.segundoDe), agora); const dd = sd && sd.dias.find((x) => x.data === data);
        if (!dd) throw Object.assign(new Error('O desconto do 2º dia não vale mais para essa data. Fale com a gente.'), { status: 409 });
        valor = dd.valor; r.segundo_de = sd.origem.id;
        const [, mo, dO] = sd.origem.data.split('-');
        r.obs = `🔥 2º dia emendado com a reserva de ${dO}/${mo}${dd.troca ? ` (o dia ${dO}/${mo} já pago cheio; aqui só a diferença)` : ''}${obs ? ` · ${obs}` : ''}`;
      }
      r = { ...r, espaco, quadras: 0, valor, valor_pix: body.pagarTotal ? valor : L.round2(valor * (Number(c.sinalEventoPct) || 100) / 100) };
    }

    // quadra pelo site: o horário fica segurado só 5 min até o 1º PIX (não trava a agenda à toa); evento continua com holdMin
    const hold = mp.modo() === 'manual' ? (Number(c.holdManualMin) || 180) : tipo === 'quadra' ? (Number(c.holdQuadraMin) || 5) : c.holdMin;
    const expira = new Date(Date.now() + hold * 60e3);
    r.expira_em = expira.toISOString();
    // o Mercado Pago exige pelo menos 30 min de validade no PIX; se pagar depois que o horário soltou, confirma se ainda estiver livre (senão vira conflito)
    const pixAte = new Date(Math.max(expira.getTime(), Date.now() + 31 * 60e3));
    const [y, m, d] = data.split('-');
    const desc = tipo === 'quadra'
      ? `Arena Kanoa - ${r.quadras} quadra(s) ${d}/${m} ${r.inicio}-${r.fim}`
      : `Arena Kanoa - evento (${r.espaco === 'arena' ? 'Arena Completa' : 'quiosque'}) ${d}/${m}/${y}${r.valor_pix < r.valor ? ' - sinal' : ''}`;

    const pix = r.partes ? { id: 'partes', copia: null, qrBase64: null, teste: mp.modoTeste() } : await mp.criarPix({
      reservaId: r.id, valor: r.valor_pix, descricao: desc, nome,
      email: email || process.env.PIX_EMAIL_PADRAO || 'reservas@arenakanoa.com.br',
      expiraEm: pixAte,
      notificationUrl: BASE_URL ? `${BASE_URL}/webhooks/mp` : undefined,
    });
    r.mp_payment_id = pix.id;
    r.pix_copia = pix.copia;
    r.pix_qr = pix.qrBase64;

    await db.run(
      `INSERT INTO reservas (id, tipo, data, inicio, fim, quadras, espaco, resp, telefone, email, valor, valor_pix, status, origem,
        mp_payment_id, pix_copia, pix_qr, expira_em, obs, criado, quadras_num, esporte, segundo_de)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)`,
      [r.id, r.tipo, r.data, r.inicio || null, r.fim || null, r.quadras || 0, r.espaco || null, r.resp, r.telefone, r.email || null,
        r.valor, r.valor_pix, r.status, r.origem, r.mp_payment_id, r.pix_copia || null, r.pix_qr || null, r.expira_em, r.obs || null, r.criado, r.quadras_num || null, r.esporte || null, r.segundo_de || null],
    );
    if (r.partes) {
      await db.run('UPDATE reservas SET partes = $1 WHERE id = $2', [JSON.stringify(r.partes), r.id]);
      r.partes = await gerarPixPartesSemTrava(r.id);
      return { ...publica(r), copia: r.partes[0].copia || null, qr: r.partes[0].qr || null, valorPix: r.partes[0].valor, teste: pix.teste };
    }
    if (mp.modo() === 'manual') avisos.avisarReserva(r, 'aguardando');
    return { ...publica(r), teste: pix.teste };
  });
}

// ---------- admin ----------
function assinar(v) { return crypto.createHmac('sha256', SESSION_SECRET).update(v).digest('hex'); }
const digital = (hash) => crypto.createHash('sha256').update(String(hash || '')).digest('hex').slice(0, 16);
function cookieSessao(uidUsuario, hash, sessao) {
  const v = `${uidUsuario}.${Date.now()}`;
  return `${v}.${assinar(`${v}.${digital(`${hash}|${sessao || ''}`)}`)}`;
}
async function usuarioDaSessao(req) {
  const m = /(?:^|;\s*)adm=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return null;
  const partes = decodeURIComponent(m[1]).split('.');
  if (partes.length !== 3 || partes[2].length !== 64) return null;
  const [id, ts, sig] = partes;
  if (Date.now() - Number(ts) > 30 * 864e5) return null;
  const u = await db.get('SELECT id, login, nome, hash, sessao FROM usuarios WHERE id = $1', [id]);
  if (!u || senhaPendente(u.hash)) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(assinar(`${id}.${ts}.${digital(`${u.hash}|${u.sessao || ''}`)}`)))) return null;
  return { id: u.id, login: u.login, nome: u.nome };
}

// senhas com scrypt
function hashSenha(senha) {
  const sal = crypto.randomBytes(16).toString('hex');
  return `${sal}:${crypto.scryptSync(senha, sal, 64).toString('hex')}`;
}
// senha ainda não criada: '' (antigo) ou 'pendente:<data>' (criado/zerado pelo administrador)
const senhaPendente = (hash) => !hash || String(hash).startsWith('pendente:');
// senha pendente guarda a data e o código de primeiro acesso (6 números que o administrador passa para a pessoa)
const marcaPendente = (codigo) => `pendente:${agoraISO()}|${codigo ? crypto.createHash('sha256').update(String(codigo)).digest('hex') : ''}`;
const novoCodigo = () => String(crypto.randomInt(100000, 1000000));
function confereSenha(senha, hash) {
  if (senhaPendente(hash)) return false;
  const [sal, h] = String(hash).split(':');
  if (!sal || !h || h.length !== 128) return false;
  const calc = crypto.scryptSync(String(senha), sal, 64);
  return crypto.timingSafeEqual(calc, Buffer.from(h, 'hex'));
}
const normLogin = (l) => String(l || '').trim().toLowerCase();
async function criarUsuario(login, nome, senha) {
  login = normLogin(login);
  if (!/^[a-z0-9._-]{3,30}$/.test(login)) throw Object.assign(new Error('Usuário: 3 a 30 letras/números, sem espaço nem acento.'), { status: 400 });
  if (senha && String(senha).length < 8) throw Object.assign(new Error('A senha precisa ter pelo menos 8 caracteres.'), { status: 400 });
  if (await db.get('SELECT id FROM usuarios WHERE login = $1', [login])) throw Object.assign(new Error('Esse usuário já existe.'), { status: 409 });
  const u = { id: uid(), login, nome: String(nome || login).slice(0, 60) };
  if (!senha) u.codigo = novoCodigo();
  await db.run('INSERT INTO usuarios (id, login, nome, hash, criado) VALUES ($1,$2,$3,$4,$5)', [u.id, u.login, u.nome, senha ? hashSenha(senha) : marcaPendente(u.codigo), agoraISO()]);
  return u;
}
// o dono é o primeiro usuário criado (o Guilherme): só ele cria/remove acessos e zera senhas
async function idDono() { const d = await db.get('SELECT id FROM usuarios ORDER BY criado LIMIT 1'); return d && d.id; }
const soDono = () => Object.assign(new Error('Só o administrador principal pode fazer isso.'), { status: 403 });

const bloqDono = new Map(); const bloqFalhasDono = new Map(); let falhasDonoGeral = []; let travaDonoAte = 0;
const aparelhoDe = (req) => { const ua = String(req.headers['user-agent'] || ''); return /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'aparelho desconhecido'; };
const quemE = (eu) => (eu ? String(eu.nome || eu.login || '').trim() : '') || null;
const reais = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
// histórico de quem mexeu na reserva pelo painel, uma linha por ação: "2026-12-14 17:10|Guilherme|cancelou"
async function registrar(id, eu, acao) {
  const r = await db.get('SELECT historico FROM reservas WHERE id = $1', [id]);
  if (!r) return;
  const a = L.agoraLocal();
  const linha = `${a.data} ${String(Math.floor(a.min / 60)).padStart(2, '0')}:${String(a.min % 60).padStart(2, '0')}|${quemE(eu) || '?'}|${acao}`;
  await db.run('UPDATE reservas SET historico = $1 WHERE id = $2', [[r.historico, linha].filter(Boolean).join('\n').slice(-2000), id]);
}
const DONOS = ['Guilherme', 'Jussara', 'Juliana', 'Tiago'];
// início da reserva (para cobrar 24h antes): quadra pela hora de início; evento às 8h do dia
const inicioDe = (r) => Date.parse(`${r.data}T${r.tipo === 'evento' || !r.inicio ? '08:00' : r.inicio}:00-04:00`);
// gera o PIX de uma reserva do painel e grava na reserva (o pagamento confirma sozinho pelo webhook)
async function gerarPixPainel(r, valor) {
  // PIX de bloqueio que virou cobrança (jogo já marcado/acontecendo): vale 7 dias para a galera pagar com calma
  // todo PIX gerado pelo painel vale 7 dias (antes vencia às 23h59 do dia do jogo e a galera que pagava depois não conseguia)
  const ate = Date.now() + 7 * 864e5;
  const onde = r.tipo === 'evento' ? (r.espaco === 'quiosque' ? 'Quiosque' : 'Arena Completa') : `quadra ${r.inicio || ''}`;
  const pix = await mp.criarPix({ reservaId: r.id, valor, descricao: `Arena Kanoa - ${onde} ${r.data.slice(8)}/${r.data.slice(5, 7)}`, nome: r.resp,
    email: process.env.PIX_EMAIL_PADRAO || 'reservas@arenakanoa.com.br', expiraEm: new Date(ate), notificationUrl: BASE_URL ? `${BASE_URL}/webhooks/mp` : undefined, chaveUnica: `${r.id}-${Date.now()}` });
  await db.run('UPDATE reservas SET mp_payment_id = $1, pix_copia = $2, pix_qr = $3, valor_pix = $4 WHERE id = $5', [pix.id, pix.copia || null, pix.qrBase64 || null, valor, r.id]);
  return pix;
}
// "a receber": o PIX do valor todo sai sozinho 24h antes e o link vai para o WhatsApp de vocês
// ---------- PIX dividido por pagador (só pelo painel) ----------
const quitada = (x) => x && (x.status === 'pago' || x.status === 'isento');
const lerPartes = (r) => { try { const a = JSON.parse(r.partes || 'null'); return Array.isArray(a) ? a : null; } catch { return null; } };
// valor com um caractere invisível entre os dígitos: o WhatsApp/iPhone não deixa ele verde clicável
// sem link no WhatsApp/iPhone: cifrão largo (R＄) não vira dinheiro e o \u2060 entre os dígitos não deixa virar número ou horário
const semLink = (t) => String(t).replace('R$', 'R＄').replace(/(\d)(?=[\d,.:])/g, '$1\u2060');
// ordem para o centavo que sobra: dono responsável primeiro, depois os PIX na ordem, depois os outros donos
function rateioDonos(total, pagam, donos, resp) {
  const ordem = [...donos.filter((d) => d === resp).map((d) => ['d', donos.indexOf(d)]), ...pagam.map((x, k) => ['p', k]), ...donos.map((d, k) => ['d', k]).filter(([, k]) => donos[k] !== resp)];
  const vals = L.rateio(total, ordem.map(([t, k]) => t === 'p' ? pagam[k].pessoas : 1));
  const vp = [], vd = []; ordem.forEach(([t, k], j) => { (t === 'p' ? vp : vd)[k] = vals[j]; });
  return { vp, vd };
}
// links curtos (sem o https:// e com só o começo do código da reserva)
const HOST_PUB = BASE_PUB.replace(/^https?:\/\//, '');
const linkParte = (id, i) => `${HOST_PUB}/p/${String(id).slice(0, 6)}-${i}`;
const linkAcomp = (id) => `${HOST_PUB}/a/${String(id).slice(0, 6)}`;
function textoGrupo(r, partes) {
  const onde = `${r.quadras_num ? 'Quadra ' + String(r.quadras_num).replace(',', ' e ') : 'Quadra'} · ${r.data.slice(8)}/${r.data.slice(5, 7)} · ${semLink(r.inicio)} às ${semLink(r.fim)}`;
  const vs = partes.filter((x) => !x.restante && x.status !== 'transferida');
  const total = L.round2(vs.reduce((t, x) => t + (Number(x.valor) || 0), 0)); const N = vs.reduce((t, x) => t + (Number(x.pessoas) || 1), 0);
  const linhas = [`🎾 ${onde}`, `💰 Total ${semLink(reais(total))} ÷ ${N} pessoa${N === 1 ? '' : 's'} = ${semLink(reais(L.round2(total / (N || 1))))} para cada um`, '', 'Toque no seu link para pagar:'];
  partes.forEach((x, i) => { if (x.restante || x.status === 'transferida') return; linhas.push(`• ${x.nome}: ${semLink(reais(x.valor))}${quitada(x) ? ' ✅ pago' : ` 👉 ${linkParte(r.id, i)}`}`); });
  linhas.push('', `👀 Quem já pagou: ${linkAcomp(r.id)}`);
  return linhas.join('\n');
}
// gera (ou refaz, se venceu) o PIX de cada parte que ainda não foi paga
async function gerarPixPartes(id, soVencidos = false) { return exclusivo(() => gerarPixPartesSemTrava(id, soVencidos)); }
async function gerarPixPartesSemTrava(id, soVencidos = false) {
  {
    const r = await db.get('SELECT * FROM reservas WHERE id = $1', [id]);
    const partes = lerPartes(r) || [];
    const agora = agoraISO();
    // gera os PIX de 4 em 4 ao mesmo tempo (um por um demorava demais com muitos pagadores)
    const fazer = async (i) => {
      const x = partes[i];
      if (quitada(x) || x.status === 'transferida') return;
      if (x.pixId && (soVencidos ? x.expira > agora : true) && !(x.expira <= agora)) return;
      const v = (Number(x.v) || 0) + 1;
      // pelo site: o PIX de cada um vale até o horário do jogo (no máx. 24h); pelo painel: 7 dias
      const renov = partes[0] && partes[0].renov && r.status === 'pendente' && r.expira_em;
      const ate = renov ? new Date(Math.max(Date.now() + 35 * 60e3, Date.parse(r.expira_em))) : r.origem === 'site' ? new Date(Math.max(Date.now() + 35 * 60e3, Math.min(Date.now() + 864e5, inicioDe(r)))) : new Date(Date.now() + 7 * 864e5);
      try {
        const pix = await mp.criarPix({ reservaId: `parte-${r.id}-${i}-${v}`, valor: x.valor, descricao: `Arena Kanoa - ${r.tipo === 'fixo' ? `fixo mensal ${r.data.slice(5, 7)}/${r.data.slice(0, 4)}` : `quadra ${r.data.slice(8)}/${r.data.slice(5, 7)}`} - ${x.nome}`, nome: x.nome,
          email: process.env.PIX_EMAIL_PADRAO || 'reservas@arenakanoa.com.br', expiraEm: ate, notificationUrl: BASE_URL ? `${BASE_URL}/webhooks/mp` : undefined });
        Object.assign(x, { v, pixId: pix.id, copia: pix.copia || null, qr: pix.qrBase64 || null, expira: ate.toISOString() });
      } catch (e) { console.error('[parte pix]', e.message); }
    };
    for (let k = 0; k < partes.length; k += 4) await Promise.all(partes.slice(k, k + 4).map((_, j) => fazer(k + j)));
    await db.run('UPDATE reservas SET partes = $1, mp_payment_id = COALESCE(mp_payment_id, $2) WHERE id = $3', [JSON.stringify(partes), 'partes', id]);
    return partes;
  }
}
async function aplicarParte(id, i, pagoEm, quem, isento = false) {
  return exclusivo(async () => {
    const r = await db.get('SELECT * FROM reservas WHERE id = $1', [id]);
    const partes = r && lerPartes(r);
    if (!partes || !partes[i] || quitada(partes[i])) return;
    const atrasado = partes[i].status === 'transferida';
    Object.assign(partes[i], { status: isento ? 'isento' : 'pago', pagoEm: pagoEm || agoraISO(), copia: null, qr: null }, isento ? { dono: quemE(quem) } : {});
    // amigo pagou depois que a parte dele passou para quem reservou: diminui o restante (ou avisa se o restante já foi pago)
    let extra = '';
    if (atrasado) {
      const k = partes.findIndex((x) => x.restante);
      if (k >= 0 && !quitada(partes[k])) {
        partes[k].valor = L.round2(partes[k].valor - partes[i].valor);
        if (partes[k].valor <= 0.009) Object.assign(partes[k], { status: 'pago', valor: 0, copia: null, qr: null, pixId: null });
        else Object.assign(partes[k], { pixId: null, copia: null, qr: null, expira: null });
        extra = ' (pagou depois do prazo: o restante de quem reservou diminuiu)';
      } else if (k >= 0) extra = ` ⚠️ pagou depois do prazo e o restante já tinha sido pago: devolver ${reais(partes[i].valor)}`;
    }
    const todos = partes.every((x) => quitada(x) || x.status === 'transferida');
    const pagoTotal = L.round2(partes.filter((x) => x.status === 'pago').reduce((t, x) => t + x.valor, 0));
    await db.run('UPDATE reservas SET partes = $1, valor_pix = $2 WHERE id = $3', [JSON.stringify(partes), pagoTotal, id]);
    if (r.origem === 'site' && r.status === 'pendente') {
      // site: a quadra fica reservada no primeiro PIX; a galera tem 1h (ou até o jogo) para pagar o resto
      let livre = L.ativa(r, agoraISO()); let novaQ = null;
      if (!livre) { const c = await cfg(); const outras = (await reservasEntre(r.data, r.data)).filter((x) => x.id !== r.id); const oc = L.ocupacaoDoDia(c, r.data, outras, agoraISO()); const qs = oc.quadrasBloqueadas ? null : L.escolherQuadras(c, oc, L.toMin(r.inicio), L.toMin(r.fim), r.quadras); livre = !!qs; if (qs) novaQ = qs.join(','); }
      // pagou depois dos 5 min e a quadra escolhida foi ocupada, mas a outra está livre: passa para a outra
      if (novaQ && novaQ !== r.quadras_num) { await db.run('UPDATE reservas SET quadras_num = $1 WHERE id = $2', [novaQ, id]); await registrar(id, { nome: 'Sistema' }, `PIX pago depois do prazo: passou para a Quadra ${novaQ.replace(',', ' e ')}`); }
      const prazo = partes[0].renov && r.expira_em ? new Date(Math.max(Date.now() + 3600e3, Date.parse(r.expira_em))).toISOString() : new Date(Math.min(Date.now() + 3600e3, Math.max(Date.now() + 10 * 60e3, inicioDe(r)))).toISOString();
      partes[0].prazo = prazo;
      // fixo mensal: as outras datas do mês seguem a mesma situação (se o prazo venceu, confere cada data)
      if (r.grupo && !L.ativa(r, agoraISO())) { const c = await cfg(); for (const x of await db.all('SELECT * FROM reservas WHERE grupo = $1 AND id <> $2', [r.grupo, id])) { const outras = (await reservasEntre(x.data, x.data)).filter((o) => o.id !== x.id && o.grupo !== r.grupo); const oc = L.ocupacaoDoDia(c, x.data, outras, agoraISO()); if (oc.quadrasBloqueadas || !L.escolherQuadras(c, oc, L.toMin(x.inicio), L.toMin(x.fim), x.quadras)) livre = false; } }
      await db.run('UPDATE reservas SET partes = $1, status = $2, pago_em = $3 WHERE id = $4', [JSON.stringify(partes), livre ? 'confirmada' : 'conflito', agoraISO(), id]);
      if (r.grupo) await db.run('UPDATE reservas SET status = $1, pago_em = $2 WHERE grupo = $3 AND id <> $4', [livre ? 'confirmada' : 'conflito', agoraISO(), r.grupo, id]);
      avisos.avisarReserva(await comNumero(await db.get('SELECT * FROM reservas WHERE id = $1', [id])), livre ? 'pago' : 'conflito');
    } else if (todos) { await db.run("UPDATE reservas SET status = 'confirmada', pago_em = $1 WHERE id = $2 AND status = 'pendente'", [agoraISO(), id]); if (r.grupo) await db.run("UPDATE reservas SET status = 'confirmada', pago_em = $1 WHERE grupo = $2 AND status = 'pendente'", [agoraISO(), r.grupo]); }
    await registrar(id, quem || { nome: 'Mercado Pago' }, `${partes[i].nome} ${isento ? `marcado como pago pelo painel (dono, sem PIX): ${reais(partes[i].valor)}` : `pagou ${reais(partes[i].valor)}`}${todos ? ' (todos pagaram)' : ''}${extra}`);
    const faltam = partes.filter((x) => !quitada(x) && x.status !== 'transferida');
    if (isento) return;
    avisos.enviar(`💰 *${partes[i].nome} pagou ${reais(partes[i].valor)}* ✅${extra}\n${r.quadras_num ? 'Quadra ' + String(r.quadras_num).replace(',', ' e ') : 'Quadra'} · ${r.data.slice(8)}/${r.data.slice(5, 7)} · ${r.inicio} às ${r.fim}\n${todos ? 'Todos pagaram! 🎉' : `Faltam: ${faltam.map((x) => `${x.nome} (${reais(x.valor)})`).join(', ')}`}`).catch(() => {});
  });
}
// confere no Mercado Pago as partes ainda não pagas (quando a tela de quem reservou pergunta)
async function checarPartes(r) {
  if (mp.modo() !== 'mp') return r;
  const partes = lerPartes(r) || [];
  let mudou = false;
  for (let i = 0; i < partes.length; i++) {
    const x = partes[i];
    if (quitada(x) || !x.pixId) continue;
    if (x.checado && Date.now() - Date.parse(x.checado) < 8000) continue;
    x.checado = agoraISO(); mudou = true;
    try { const pg = await mp.consultar(x.pixId); if (pg && pg.status === 'approved') { await db.run('UPDATE reservas SET partes = $1 WHERE id = $2', [JSON.stringify(partes), r.id]); mudou = false; await aplicarParte(r.id, i, pg.pagoEm); return checarPartes(await db.get('SELECT * FROM reservas WHERE id = $1', [r.id])); } } catch {}
  }
  if (mudou) await db.run('UPDATE reservas SET partes = $1 WHERE id = $2', [JSON.stringify(partes), r.id]);
  return await db.get('SELECT * FROM reservas WHERE id = $1', [r.id]);
}
async function publicaParte(id, i) {
  const r = await db.get('SELECT * FROM reservas WHERE id = $1', [id]);
  const partes = r && lerPartes(r);
  const x = partes && partes[i];
  if (!x) return null;
  if (!quitada(x) && x.pixId && mp.modo() === 'mp') {
    const ult = x.checado ? Date.parse(x.checado) : 0;
    if (Date.now() - ult > 8000) {
      x.checado = agoraISO(); await db.run('UPDATE reservas SET partes = $1 WHERE id = $2', [JSON.stringify(partes), id]);
      try { const pg = await mp.consultar(x.pixId); if (pg && pg.status === 'approved') { await aplicarParte(id, i, pg.pagoEm); x.status = 'pago'; } } catch {}
    }
  }
  const vencido = !quitada(x) && (!x.copia || (x.expira && x.expira < agoraISO()));
  return { id: r.id, tipo: 'quadra', data: r.data, inicio: r.inicio, fim: r.fim, quadras: r.quadras, quadrasNum: r.quadras_num, valor: x.valor, valorPix: x.valor,
    parte: { i, nome: x.nome, pessoas: x.pessoas }, partes: partesPublicas(r), painel: r.origem === 'admin' || undefined, copia: quitada(x) ? undefined : x.copia, qr: quitada(x) ? undefined : x.qr,
    expiraEm: x.expira || null, status: quitada(x) ? 'confirmada' : r.status === 'cancelada' ? 'cancelada' : vencido ? 'expirada' : 'pendente' };
}
// no dia seguinte ao jogo, avisa quem ainda não pagou (uma vez por dia, a partir das 9h)
async function verificarPrazoPartes() {
  const agora = agoraISO();
  const rs = await db.all("SELECT * FROM reservas WHERE origem = 'site' AND partes IS NOT NULL AND status = 'confirmada'");
  for (const r0 of rs) {
    await exclusivo(async () => {
      const r = await db.get('SELECT * FROM reservas WHERE id = $1', [r0.id]);
      const partes = lerPartes(r); if (!partes || !partes[0].prazo || partes[0].prazo > agora || partes.some((x) => x.restante)) return;
      const faltam = partes.map((x, i) => ({ x, i })).filter(({ x }) => !quitada(x));
      if (!faltam.length) return;
      const soma = L.round2(faltam.reduce((t, { x }) => t + x.valor, 0));
      faltam.forEach(({ x }) => Object.assign(x, { status: 'transferida', copia: null, qr: null }));
      partes.push({ nome: `${String(r.resp || 'Quem reservou').split(' ')[0]} (restante)`, pessoas: 0, valor: soma, status: 'pendente', restante: true, de: faltam.map(({ x }) => x.nome), deI: faltam.map(({ i }) => i) });
      await db.run('UPDATE reservas SET partes = $1 WHERE id = $2', [JSON.stringify(partes), r.id]);
      const novas = await gerarPixPartesSemTrava(r.id);
      const k = novas.length - 1;
      await registrar(r.id, { nome: 'Sistema' }, `prazo de 1h acabou: faltavam ${reais(soma)} (${faltam.map(({ x }) => x.nome).join(', ')}); virou um PIX só para quem reservou`);
      avisos.enviar([`⚠️ *Reserva dividida: faltam ${reais(soma)}*`, `${r.quadras_num ? 'Quadra ' + String(r.quadras_num).replace(',', ' e ') : 'Quadra'} · ${r.data.slice(8)}/${r.data.slice(5, 7)} · ${r.inicio} às ${r.fim}`,
        `${r.resp} · ${r.telefone}`, `Não pagaram em 1h: ${faltam.map(({ x }) => `${x.nome} (${reais(x.valor)})`).join(', ')}`, `O restante apareceu na tela de quem reservou. Link: ${BASE_PUB}/parte/${r.id}/${k}`].join('\n')).catch(() => {});
    });
  }
}
async function lembrarPartes() {
  const a = L.agoraLocal();
  if (a.min < 9 * 60) return;
  const rs = await db.all("SELECT * FROM reservas WHERE partes IS NOT NULL AND status IN ('pendente', 'confirmada') AND data < $1", [a.data]);
  for (const r of rs) {
    const partes = lerPartes(r); if (!partes) continue;
    const devendo = partes.filter((x) => !quitada(x) && x.status !== 'transferida');
    // ninguém pagou e o horário já passou: a reserva não chegou a valer, então não cobra mais e marca como expirada
    // (exceto bloqueio que virou PIX depois do jogo: aí jogaram de verdade e o PIX vale 7 dias)
    const alguemPagou = partes.some((x) => x.status === 'pago');
    if (r.status === 'pendente' && !alguemPagou && !/era um bloqueio|era uma reserva com PIX único|era o fixo|lançada depois do jogo|tempo extra/i.test(r.obs || '')) {
      await db.run("UPDATE reservas SET status = 'expirada' WHERE id = $1 OR grupo = $1", [r.id]);
      await registrar(r.id, { nome: 'sistema' }, 'expirou: ninguém pagou o PIX e o horário já passou');
      continue;
    }
    if (!devendo.length || partes.some((x) => x.lembrado === a.data)) continue;
    const novas = await gerarPixPartes(r.id, true);
    novas.forEach((x) => { if (!quitada(x)) x.lembrado = a.data; });
    if (!novas.some((x) => x.lembrado === a.data)) novas[0].lembrado = a.data;
    await db.run('UPDATE reservas SET partes = $1 WHERE id = $2', [JSON.stringify(novas), r.id]);
    avisos.enviar(`⏰ *PIX da quadra ainda não pago*\n${textoGrupo(r, novas)}\n\n🛠️ Abrir no painel: ${avisos.linkPainel(r)}`).catch(() => {});
  }
}
async function verificarCobrancas() {
  const hoje = L.agoraLocal().data;
  const rs = await db.all("SELECT * FROM reservas WHERE origem = 'admin' AND status = 'pendente' AND cobranca = 'receber' AND mp_payment_id IS NULL AND data >= $1 AND data <= $2", [hoje, L.addDias(hoje, 2)]);
  for (const r of rs) {
    if (Date.now() < inicioDe(r) - 24 * 3600e3) continue;
    if (!(Number(r.valor) > 0)) continue;
    if (lerPartes(r)) {
      const partes = await gerarPixPartes(r.id);
      avisos.enviar(`💳 *PIX da quadra prontos* (cobrança 24h antes) · mande no grupo:\n${textoGrupo(r, partes)}`).catch(() => {});
      continue;
    }
    try { await gerarPixPainel(r, Number(r.valor)); } catch (e) { console.error('[cobrança pix]', e.message); continue; }
    avisos.enviar(avisos.textoCobranca(r, Number(r.valor), `${BASE_PUB}/pagar/${r.id}`)).catch(() => {});
    console.log(`[cobrança] ${r.id}: PIX de ${r.valor} gerado`);
  }
  await verificarPrazoPartes();
  await lembrarPartes();
}
// regra dos esportes vista pelo painel (o dono pode passar por cima confirmando)
async function regraEsportePainel(c, r, esporte, excluirId) {
  if (r.tipo !== 'quadra' || !r.inicio || !r.fim) return {};
  const doDia = (await reservasEntre(r.data, r.data)).filter((x) => x.id !== excluirId && x.grupo !== excluirId);
  const oc = L.ocupacaoDoDia(c, r.data, doDia, agoraISO());
  const qs = String(r.quadras_num || '').split(',').map(Number).filter(Boolean);
  return L.regraEsporte(oc, L.toMin(r.inicio), L.toMin(r.fim), esporte, qs.length ? qs : [1]);
}
async function criarReservaAdmin(b, eu) {
  const c = await cfg();
  const tipo = ['quadra', 'evento', 'bloqueio'].includes(b.tipo) ? b.tipo : 'quadra';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(b.data || '')) throw Object.assign(new Error('Data inválida.'), { status: 400 });
  // pagamento escolhido no painel: pago (já recebido / direto no MP), sinal (PIX de 20% agora), total (PIX de 100% agora),
  // receber (segura a data; o PIX sai sozinho 24h antes), sem (bloqueio sem cobrança)
  let pagamento = ['pago', 'sinal', 'total', 'receber', 'manual', 'sem'].includes(b.pagamento) ? b.pagamento : (b.status === 'pendente' ? 'receber' : 'pago');
  // pré-reserva: um bloqueio sem cobrança, marcado para confirmar depois (vira reserva de verdade pelo botão na Agenda)
  const pre = tipo === 'bloqueio' && b.pagamento === 'pre'; if (pre) pagamento = 'sem';
  const r = {
    id: uid(), tipo, data: b.data, inicio: b.inicio || null, fim: b.fim || null,
    quadras: Number(b.quadras) || (tipo === 'quadra' ? 1 : 0),
    espaco: b.espaco || null, resp: String(b.resp || '').slice(0, 80), telefone: b.telefone || null,
    valor: Number(b.valor) || 0, semValor: b.valor === undefined || b.valor === null || b.valor === '', obs: b.obs || null,
  };
  const deQuadra = tipo === 'quadra' || (tipo === 'bloqueio' && r.espaco !== 'tudo');
  if (deQuadra && (!r.inicio || !r.fim)) throw Object.assign(new Error('Escolha o horário na tabela das quadras.'), { status: 400 });
  // bloqueio que vira reserva com PIX: o bloqueio sai e a reserva nova entra no lugar
  if (b.extraDe) r.deBloqueio = true; // PIX do tempo extra vale 7 dias
  // reserva lançada depois do jogo (dia ou horário que já passou): o PIX vale 7 dias e ela não expira sozinha
  if (['quadra', 'evento'].includes(tipo) && r.data && Date.parse(`${r.data}T${r.inicio || '23:59'}:00-04:00`) < Date.now()) {
    r.deBloqueio = true; if (!b.deBloqueio && !b.deFixo) r.obs = [r.obs, 'lançada depois do jogo'].filter(Boolean).join(' | ');
  }
  if (['quadra', 'evento'].includes(tipo) && b.deBloqueio) {
    const bl = await db.get('SELECT * FROM reservas WHERE id = $1', [String(b.deBloqueio)]);
    if (bl && bl.tipo === 'bloqueio' && !bl.manut && bl.status === 'confirmada') {
      await db.run("UPDATE reservas SET status = 'cancelada' WHERE id = $1", [bl.id]);
      const eraPre = bl.cobranca === 'pre';
      await registrar(bl.id, eu, eraPre ? 'confirmou a pré-reserva' : 'transformou o bloqueio em reserva com PIX');
      r.obs = [r.obs, eraPre ? 'era uma pré-reserva' : 'era um bloqueio'].filter(Boolean).join(' | '); if (!eraPre) r.deBloqueio = true;
      r.numero = bl.numero || null; r.editado = { de: eraPre ? 'pre' : 'bloqueio', criado: bl.criado };
    } else if (bl && bl.tipo === 'quadra' && tipo === 'quadra' && bl.status === 'pendente' && !(lerPartes(bl) || []).some((x) => x.status === 'pago')) {
      // reserva de quadra com PIX ainda não pago que vira "PIX da galera" (dividido) depois do jogo
      await db.run("UPDATE reservas SET status = 'cancelada' WHERE id = $1", [bl.id]);
      await registrar(bl.id, eu, 'trocou o PIX único pelo PIX da galera (nova reserva no lugar)');
      r.obs = [r.obs, 'era uma reserva com PIX único'].filter(Boolean).join(' | '); r.deBloqueio = true;
      if (!bl.numero) { await numerar(); const nb = await db.get('SELECT numero FROM reservas WHERE id = $1', [bl.id]); bl.numero = nb && nb.numero; }
      r.numero = bl.numero || null; r.editado = { de: 'pix_unico', criado: bl.criado };
    }
  }
  // fixo do painel (sem cobrança) que vira PIX da galera num dia: o fixo sai desse dia e entra a reserva com PIX no lugar
  if (tipo === 'quadra' && b.deFixo && b.deFixo.id) {
    const f = (c.fixos || []).find((x) => x.id === String(b.deFixo.id));
    if (f) {
      const chave = `${r.data}|${f.id}`; const set = new Set(c.fixosCancelados || []);
      if (!set.has(chave)) { set.add(chave); c.fixosCancelados = [...set].sort(); await salvarCfg({ ...c }); }
      r.obs = [r.obs, `era o fixo ${f.nome}`].filter(Boolean).join(' | '); r.deBloqueio = true;
    }
  }
  if (tipo === 'bloqueio' && r.espaco === 'tudo') pagamento = 'sem';
  if (tipo === 'bloqueio' && !['sem', 'total', 'receber', 'pago'].includes(pagamento)) pagamento = 'sem';
  if (tipo !== 'evento' && pagamento === 'sinal') pagamento = 'total';
  if (tipo === 'evento' && r.semValor) r.valor = L.precoEvento(c, r.data, r.espaco || 'arena') || 0;
  if (deQuadra && r.semValor) r.valor = L.precoQuadra(c, r.quadras, L.toMin(r.fim) - L.toMin(r.inicio), r.data);
  if (pagamento === 'sem') r.valor = 0;
  // quem jogou: divide pelo número de jogadores e tira a parte dos donos que jogaram
  const N = Math.max(0, Math.min(40, Math.floor(Number(b.jogadores) || 0)));
  if (deQuadra && pagamento !== 'sem' && N > 0) {
    const donos = (Array.isArray(b.donos) ? b.donos : []).filter((x) => DONOS.includes(x)).slice(0, N);
    const porPessoa = L.round2(r.valor / N);
    const pagantes = N - donos.length;
    const total = r.valor;
    { const { vd } = rateioDonos(total, [{ pessoas: pagantes }], donos, r.resp); r.valor = L.round2(total - vd.reduce((t, v) => t + v, 0)); }
    r.obs = [`${N} jogador${N > 1 ? 'es' : ''} · ${reais(porPessoa)} por pessoa (total ${reais(total)})${donos.length ? ` · donos que jogam (sem PIX): ${donos.join(', ')}` : ''}`, r.obs].filter(Boolean).join(' | ');
    if (r.valor <= 0) pagamento = 'sem';
    // PIX separado por pagador (casal junto num PIX só, os outros cada um o seu)
    const ps = (Array.isArray(b.partes) ? b.partes : []).map((x) => ({ nome: String(x.nome || '').trim().slice(0, 120), pessoas: Math.max(1, Math.floor(Number(x.pessoas) || 1)), nomes: (Array.isArray(x.nomes) ? x.nomes : []).map((n) => String(n || '').trim().slice(0, 40)).filter(Boolean).slice(0, 20) })).filter((x) => x.nome);
    if (['total', 'receber', 'manual'].includes(pagamento) && (ps.length || donos.length)) {
      const soma = ps.reduce((t, x) => t + x.pessoas, 0);
      if (ps.length && soma !== pagantes) throw Object.assign(new Error(`Os pagadores somam ${soma} pessoa${soma === 1 ? '' : 's'}, mas são ${pagantes} pagando. Confira.`), { status: 400 });
      // sem pagadores separados: um PIX só para o restante, no nome do responsável
      const pagam = ps.length ? ps : [{ nome: r.resp && !donos.includes(r.resp) ? r.resp : 'Galera', pessoas: pagantes }];
      // centavo que sobra: para os primeiros da lista (o dono responsável, se for o caso, é o primeiro)
      const { vp, vd } = rateioDonos(total, pagam, donos, r.resp);
      r.partes = pagam.map((x, k) => ({ nome: x.nome, pessoas: x.pessoas, ...(x.nomes && x.nomes.length ? { nomes: x.nomes } : {}), valor: vp[k], status: 'pendente' }));
      // donos que jogam entram na lista já como pagos (para a galera aparece "pago", aqui fica "isento")
      const agora = agoraISO();
      donos.forEach((d, k) => r.partes.push({ nome: d, pessoas: 1, valor: vd[k], status: 'isento', pagoEm: agora, dono: d }));
      r.valor = L.round2(r.partes.filter((x) => x.status !== 'isento').reduce((t, x) => t + x.valor, 0));
    }
  }
  r.status = ['sinal', 'total', 'receber', 'manual'].includes(pagamento) ? 'pendente' : 'confirmada';
  r.cobranca = pre ? 'pre' : pagamento;
  const expira = r.status === 'pendente' ? '9999-12-31T00:00:00.000Z' : null; // pendente do painel segura a data até pagar
  // quadra: escolhida no painel (1, 2 ou 1,2) ou automática (Quadra 1 sempre que der)
  r.quadras_num = null;
  if (tipo !== 'evento' && r.inicio && r.fim && r.quadras) {
    const escolhida = String(b.quadras_num || 'auto');
    if (escolhida !== 'auto') r.quadras_num = escolhida;
    else {
      const oc = L.ocupacaoDoDia(c, r.data, await reservasEntre(r.data, r.data), agoraISO());
      const qs = L.escolherQuadras(c, oc, L.toMin(r.inicio), L.toMin(r.fim), r.quadras);
      r.quadras_num = qs ? qs.join(',') : null;
      if (!qs) r.obs = `${r.obs ? r.obs + ' | ' : ''}Sem quadra livre no horário: confira`;
    }
    if (r.quadras_num && r.quadras_num.split(',').length !== r.quadras) r.quadras = r.quadras_num.split(',').length;
  }
  if (r.tipo === 'quadra') {
    r.esporte = L.ESPORTES[b.esporte] ? b.esporte : 'beach';
    const regra = await regraEsportePainel(c, r, r.esporte, b.deBloqueio);
    if ((regra.bloqueio || regra.aviso) && !b.confirmaEsporte) throw Object.assign(new Error(regra.msg), { status: 409, codigo: 'esporte_aviso' });
  }
  await db.run(
    `INSERT INTO reservas (id, tipo, data, inicio, fim, quadras, espaco, resp, telefone, valor, valor_pix, status, origem, expira_em, obs, criado, quadras_num, por, cobranca, esporte, numero)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'admin',$13,$14,$15,$16,$17,$18,$19,$20)`,
    [r.id, r.tipo, r.data, r.inicio, r.fim, r.quadras, r.espaco, r.resp, r.telefone, r.valor, pagamento === 'pago' ? r.valor : 0, r.status, expira, r.obs, agoraISO(), r.quadras_num, quemE(eu), r.cobranca, r.esporte || null, r.numero || null], // edição: continua com o mesmo número
  );
  if (r.partes) {
    await db.run('UPDATE reservas SET partes = $1 WHERE id = $2', [JSON.stringify(r.partes), r.id]);
    if (pagamento === 'total') r.partes = await gerarPixPartes(r.id);
    r.links = pagamento === 'total' ? r.partes.map((x, i) => ({ nome: x.nome, pessoas: x.pessoas, valor: x.valor, dono: x.status === 'isento', link: `${BASE_PUB}/parte/${r.id}/${i}` })) : null;
    r.acompanhar = `${BASE_PUB}/acompanhar/${r.id}`;
    r.mensagemGrupo = pagamento === 'total' ? textoGrupo(r, r.partes) : null;
    return r;
  }
  if (pagamento === 'sinal' || pagamento === 'total') {
    const valorPix = pagamento === 'sinal' ? L.round2(r.valor * (c.sinalEventoPct || 20) / 100) : r.valor;
    const pix = await gerarPixPainel(r, valorPix);
    Object.assign(r, { valor_pix: valorPix, mp_payment_id: pix.id });
  }
  r.link = pagamento === 'sinal' || pagamento === 'total' ? `${BASE_PUB}/pagar/${r.id}` : null;
  return r;
}

// ---------- estornos (PIX devolvido) ----------
// lê o histórico das reservas de um mesmo pagamento e devolve cada devolução com valor e data:
// total no Mercado Pago (reserva cancelada), devolução de um dia pelo painel, ou devolução parcial feita direto no MP
const numBR = (t) => Number(String(t).replace(/[^\d,]/g, '').replace(',', '.')) || 0;
function linhasHist(r) { return String(r.historico || '').split('\n').filter(Boolean).map((l) => { const [quando, quem, acao] = l.split('|'); return { data: (quando || '').slice(0, 10), quem, acao: acao || '' }; }); }
function estornosDoGrupo(rows) {
  const mestre = rows.find((r) => !r.grupo || r.grupo === r.id) || rows[0];
  const out = [];
  const total = linhasHist(mestre).filter((h) => /PIX devolvido: reserva cancelada|PIX contestado/.test(h.acao)).pop();
  if (total && mestre.status === 'cancelada') return [{ id: mestre.id, valor: L.round2(Number(mestre.valor_pix) || 0), data: total.data, como: /contestado/.test(total.acao) ? 'contestado no banco' : 'devolvido no Mercado Pago', r: mestre }];
  let painel = 0;
  for (const r of rows) for (const h of linhasHist(r)) { const mm = /devolveu (R\$\s?[\d.]+,\d{2}) no PIX/.exec(h.acao); if (mm) { const v = numBR(mm[1]); painel += v; out.push({ id: r.id, valor: v, data: h.data, como: /\(dono\)/.test(h.acao) ? `parte do dono devolvida (${h.quem})` : `cancelado pelo painel (${h.quem})`, r }); } }
  const parc = linhasHist(mestre).map((h) => ({ h, mm: /devolução parcial de (R\$\s?[\d.]+,\d{2})/.exec(h.acao) })).filter((x) => x.mm).map((x) => ({ v: numBR(x.mm[1]), data: x.h.data }));
  const maxParc = parc.reduce((a, x) => (x.v > a.v ? x : a), { v: 0, data: null });
  if (maxParc.v > painel + 0.009) out.push({ id: mestre.id, valor: L.round2(maxParc.v - painel), data: maxParc.data, como: 'devolução parcial no Mercado Pago', r: mestre });
  return out;
}
// todas as devoluções dos pagamentos que têm histórico de devolução
async function estornosTodos() {
  const rs = await db.all("SELECT * FROM reservas WHERE historico LIKE '%devol%' OR historico LIKE '%contestado%'");
  const grupos = {}; for (const r of rs) (grupos[r.grupo || r.id] ||= []).push(r);
  // garante que o mestre do grupo esteja junto (ele guarda o valor pago)
  for (const g of Object.keys(grupos)) if (!grupos[g].some((r) => r.id === g)) { const m = await db.get('SELECT * FROM reservas WHERE id = $1', [g]); if (m) grupos[g].push(m); }
  return Object.entries(grupos).flatMap(([g, rows]) => estornosDoGrupo(rows).map((e) => ({ ...e, grupo: g })));
}

// ---------- relatórios do mês (aba Relatórios do painel) ----------
const titulo = (n) => String(n || '').trim().toLowerCase().replace(/\s+/g, ' ').replace(/(^|\s)\S/g, (x) => x.toUpperCase());
const separaNomes = (n) => String(n || '').split(/\s*,\s*|\s+e\s+/i).map((x) => x.trim()).filter((x) => x.length > 1);
// os relatórios começam a contar daqui (antes disso foram testes / conta antiga)
const RELATORIO_DESDE = '2026-12-15';
const RELATORIO_TESTES_ATE = '2026-12-15T20:45:00.000Z'; // 15/12 17:45 de Brasília
// relatório do ano: junta os 12 meses (mesmas regras do relatório do mês) + número de reservas (nº) de cada mês
async function relatorioAno(c, ano) {
  const meses = [];
  for (let m = 1; m <= 12; m++) meses.push(await relatorioMes(c, `${ano}-${String(m).padStart(2, '0')}`));
  await numerar();
  const nums = await db.all("SELECT data, numero, tipo FROM reservas WHERE numero IS NOT NULL AND data >= $1 AND data <= $2 AND status IN ('confirmada','pendente','conflito')", [[`${ano}-01-01`, c.relatorioDesde || RELATORIO_DESDE].sort()[1], `${ano}-12-31`]);
  const resMes = Array(12).fill(0).map(() => new Set()); for (const r of nums) resMes[Number(r.data.slice(5, 7)) - 1].add(r.numero);
  const todos = new Set(nums.map((r) => r.numero));
  const soma = (k) => L.round2(meses.reduce((t, x) => t + (Number(x[k]) || 0), 0));
  const somaPares = (k) => { const o = {}; for (const x of meses) for (const [a, b] of x[k] || []) o[a] = (o[a] || 0) + b; return o; };
  const porDia = [0, 0, 0, 0, 0, 0, 0]; for (const x of meses) (x.porDia || []).forEach((v, i) => { porDia[i] += v; });
  // ocupação por hora no ano (média ponderada pelos dias de cada mês)
  const ocH = {}, capT = {}; for (const x of meses) { const cap = (x.diasConta || 0) * c.totalQuadras; for (const [h, p] of x.porHoraOcup || []) { ocH[h] = (ocH[h] || 0) + p * cap; capT[h] = (capT[h] || 0) + cap; } }
  // clientes: soma do ano, meses em que jogou e o último mês
  const pes = {}, alu = {};
  meses.forEach((x, i) => {
    for (const p of x.ranking || []) { const o = pes[p.nome] || (pes[p.nome] = { nome: p.nome, jogos: 0, horas: 0, pago: 0, meses: [] }); o.jogos += p.jogos; o.horas += p.horas; o.pago += p.pago; o.meses.push(i + 1); }
    for (const a of x.alugueis || []) { const o = alu[a.nome] || (alu[a.nome] = { nome: a.nome, vezes: 0, horas: 0, valor: 0 }); o.vezes += a.vezes; o.horas += a.horas; o.valor += a.valor; }
  });
  const hoje = L.agoraLocal().data; const mesAtual = hoje.slice(0, 4) === String(ano) ? Number(hoje.slice(5, 7)) : 12;
  const clientes = Object.values(pes).map((p) => ({ ...p, horas: L.round2(p.horas), pago: L.round2(p.pago), ultimo: Math.max(...p.meses) })).sort((a, b) => b.jogos - a.jogos || b.horas - a.horas);
  const ativos = meses.filter((x) => !x.antesDoInicio);
  return {
    ano: Number(ano), inicioRel: c.relatorioDesde || RELATORIO_DESDE,
    meses: meses.map((x, i) => ({ mes: x.mes, antes: x.antesDoInicio, reservas: resMes[i].size, jogos: x.jogosQuadra + x.fixosPainel, avulsos: x.avulsos, fixos: x.fixoMensal + x.fixosPainel,
      jogadores: x.jogadores, recebido: x.recebido, eventos: x.eventos.length, eventosValor: x.eventosValor, ocupacao: x.ocupacao, horas: x.horasQuadra,
      pixSite: x.pixSite, pixNaoPago: x.pixNaoPago, novos: (x.novos || []).length, cancelados: x.cancelados, site: x.pelosite, painel: x.pelopainel, divididas: x.divididas })),
    totais: { reservas: todos.size, jogos: meses.reduce((t, x) => t + x.jogosQuadra + x.fixosPainel, 0), jogadores: soma('jogadores'), recebido: soma('recebido'),
      eventos: meses.reduce((t, x) => t + x.eventos.length, 0), eventosValor: soma('eventosValor'), horas: soma('horasQuadra'),
      ocupacao: soma('horasDisp') ? Math.round(soma('horasQuadra') / soma('horasDisp') * 1000) / 10 : 0,
      pixSite: soma('pixSite'), pixNaoPago: soma('pixNaoPago'), cancelados: soma('cancelados'), site: soma('pelosite'), painel: soma('pelopainel'), divididas: soma('divididas'),
      clientes: clientes.length, mesesComDados: ativos.length },
    porDia, porHora: Object.entries(somaPares('porHora')).sort(), porEsporte: Object.entries(somaPares('porEsporte')).sort((a, b) => b[1] - a[1]),
    porHoraOcup: Object.keys(ocH).sort().map((h) => [h, capT[h] ? Math.round(ocH[h] / capT[h]) : 0]),
    usoQuadra: [1, 2].map((q) => [`Quadra ${q}`, L.round2(meses.reduce((t, x) => t + ((x.usoQuadra || []).find((u) => u[0] === `Quadra ${q}`) || [0, 0])[1], 0))]),
    clientes: clientes.slice(0, 50),
    sumiram: clientes.filter((p) => p.jogos >= 2 && p.ultimo <= mesAtual - 2).slice(0, 40),
    fieis: clientes.filter((p) => new Set(p.meses).size >= 3).length,
    alugueis: Object.values(alu).map((a) => ({ ...a, horas: L.round2(a.horas), valor: L.round2(a.valor) })).sort((a, b) => b.vezes - a.vezes).slice(0, 30),
    novosPorMes: meses.map((x) => (x.novos || []).length),
    eventos: meses.flatMap((x) => x.eventos),
  };
}
async function relatorioMes(c, mes, csv, soTotais) {
  const inicioRel = c.relatorioDesde || RELATORIO_DESDE;
  const de0 = `${mes}-01`, ate = `${mes}-31`;
  const de = de0 < inicioRel ? inicioRel : de0;
  // reservas de teste feitas pelo site até 15/12 17:45 (amigos testando) que não viraram reserva paga: ficam fora
  const rs = (de > ate ? [] : await reservasEntre(de, ate)).filter((r) => !(r.origem === 'site' && r.status !== 'confirmada' && r.criado && r.criado < RELATORIO_TESTES_ATE));
  const [y, m] = mes.split('-').map(Number);
  const desde = new Date(Date.UTC(y, m - 1, 1, 4)).toISOString(), ateISO = new Date(Date.UTC(y, m, 1, 4)).toISOString();
  const desdeRel = new Date(Date.parse(`${inicioRel}T00:00:00-04:00`)).toISOString();
  const pagos = await db.all("SELECT * FROM reservas WHERE pago_em IS NOT NULL AND pago_em >= $1 AND pago_em < $2 AND pago_em >= $3 AND valor_pix > 0", [desde, ateISO, desdeRel]);
  // devoluções: as de pagamentos deste mês saem do recebido; a lista do mês é pela data da devolução
  const est = (await estornosTodos()).filter((e) => e.data >= inicioRel);
  const idsPagos = new Set(pagos.map((r) => r.grupo || r.id));
  const devDosPagos = (filtro) => L.round2(est.filter((e) => idsPagos.has(e.grupo) && (!filtro || filtro(e))).reduce((t, e) => t + e.valor, 0));
  const estMes = est.filter((e) => e.data.startsWith(mes)).sort((a, b) => a.data.localeCompare(b.data));
  const ativa = (r) => ['confirmada', 'conflito'].includes(r.status);
  // jogo conta se foi pago (ou é do painel aguardando cobrança, que segura o horário)
  const jogos = rs.filter((r) => (ativa(r) || (r.status === 'pendente' && r.origem === 'admin')) && ['quadra', 'fixo'].includes(r.tipo));
  const horas = (r) => (L.toMin(r.fim) - L.toMin(r.inicio)) / 60;
  const pessoas = {}; const porDia = [0, 0, 0, 0, 0, 0, 0]; const porHora = {}; const porEsporte = {};
  let jogadores = 0, semInfo = 0, horasQuadra = 0, isentoValor = 0, isentoN = 0;
  const conta = (nome, h, tipo) => { const k = titulo(nome); if (!k) return; const p = (pessoas[k] ||= { nome: k, jogos: 0, horas: 0, pago: 0, fixo: 0 }); p.jogos++; p.horas += h; if (tipo === 'fixo') p.fixo++; };
  // ranking e pessoas: só jogos que já aconteceram. Fixo mensal usa a divisão do PIX do mês (guardada na 1ª data)
  const agL = L.agoraLocal(); const jogou = (r) => r.data < agL.data || (r.data === agL.data && L.toMin(r.fim) <= agL.min);
  const partesGrupo = {};
  for (const g of [...new Set(jogos.filter((r) => r.tipo === 'fixo' && r.grupo).map((r) => r.grupo))]) { const m0 = rs.find((x) => x.id === g) || await db.get('SELECT partes FROM reservas WHERE id = $1', [g]); partesGrupo[g] = m0 ? lerPartes(m0) : null; }
  const alugueis = {}; const aluga = (nome, h, valor) => { const k = titulo(nome); if (!k) return; const a = (alugueis[k] ||= { nome: k, vezes: 0, horas: 0, valor: 0 }); a.vezes++; a.horas += h; a.valor += Number(valor) || 0; };
  const pagoVisto = new Set();
  for (const r of jogos) {
    const h = horas(r); const nq = String(r.quadras_num || '').split(',').filter(Boolean).length || Number(r.quadras) || 1;
    horasQuadra += h * nq; porDia[L.diaSemana(r.data)]++; const hi = r.inicio.slice(0, 2) + 'h'; porHora[hi] = (porHora[hi] || 0) + 1;
    const esp = r.tipo === 'fixo' ? 'fixo mensal' : ({ volei: 'vôlei', futevolei: 'futevôlei' }[r.esporte] || 'beach tennis'); porEsporte[esp] = (porEsporte[esp] || 0) + 1;
    if (!jogou(r)) continue;
    aluga(r.resp, h, r.valor);
    const qjNomes = (c.quemJoga || {})[r.grupo || r.id]; // "quem jogou" marcado no painel (fixo ou reserva avulsa)
    const ps = qjNomes ? [{ nome: qjNomes.join(', '), nomes: qjNomes, pessoas: qjNomes.length, status: 'quemjoga' }] : (lerPartes(r) || (r.tipo === 'fixo' && r.grupo ? partesGrupo[r.grupo] : null));
    if (ps) {
      const linhasP = ps.filter((x) => !x.restante);
      jogadores += linhasP.reduce((t, x) => t + (Number(x.pessoas) || 0), 0);
      const chave = r.grupo || r.id;
      for (const x of linhasP) {
        const nomes = x.nomes && x.nomes.length ? x.nomes : separaNomes(x.nome);
        nomes.forEach((n) => conta(n, h, r.tipo));
        if (pagoVisto.has(chave)) continue; // o valor pago do fixo conta uma vez só, não em cada data
        if (x.status === 'isento') { isentoValor += Number(x.valor) || 0; isentoN++; }
        if (x.status === 'pago' && nomes[0]) { const k = titulo(nomes[0]); if (pessoas[k]) pessoas[k].pago += Number(x.valor) || 0; }
      }
      pagoVisto.add(chave);
    } else {
      const mj = /(\d+) jogador/.exec(r.obs || ''); if (mj) jogadores += Number(mj[1]); else semInfo++;
      conta(r.resp, h, r.tipo);
      if (r.valor_pix > 0 && pessoas[titulo(r.resp)]) pessoas[titulo(r.resp)].pago += Number(r.valor_pix) || 0;
    }
  }
  // fixos do painel (toda semana) que aconteceram no mês
  const fixos = de > ate ? [] : (await fixosNoPeriodo(c, de, ate, rs)).filter((f) => f.data.startsWith(mes) && !f.cancelado && !f.cedeAoEvento);
  const grupos = {};
  for (const f of fixos) { const h = (L.toMin(f.fim) - L.toMin(f.inicio)) / 60; const nq = String(f.quadrasNum || '1').split(',').length; if (jogou(f)) { aluga(f.nome, h * nq, 0); const qj = (c.quemJoga || {})[`fixo:${f.fixoId}`]; if (qj) { qj.forEach((n) => conta(n, h, 'fixo')); jogadores += qj.length; } } horasQuadra += h * nq; porDia[L.diaSemana(f.data)]++; const hi = f.inicio.slice(0, 2) + 'h'; porHora[hi] = (porHora[hi] || 0) + 1; const k = titulo(f.nome); (grupos[k] ||= { nome: k, vezes: 0, horas: 0 }); grupos[k].vezes++; grupos[k].horas += h * nq; }
  // horas de quadra disponíveis no mês (2 quadras, do abre ao fecha, todos os dias)
  const fimMes = new Date(Date.UTC(y, m, 0)).getUTCDate(); const dias = de > ate ? 0 : fimMes - Number(de.slice(8)) + 1; const horasDisp = dias * c.totalQuadras * (L.toMin(c.fecha) - L.toMin(c.abre)) / 60;
  const eventos = rs.filter((r) => (ativa(r) || (r.status === 'pendente' && r.origem === 'admin')) && r.tipo === 'evento');
  const canc = rs.filter((r) => r.status === 'cancelada' && r.tipo !== 'bloqueio');
  const manut = rs.filter((r) => r.tipo === 'bloqueio' && r.manut && r.status !== 'cancelada');
  const out = {
    mes, inicioRel, antesDoInicio: de > ate,
    recebidoBruto: L.round2(pagos.reduce((t, r) => t + Number(r.valor_pix || 0), 0)),
    recebido: L.round2(pagos.reduce((t, r) => t + Number(r.valor_pix || 0), 0) - devDosPagos()),
    recebidoSite: L.round2(pagos.filter((r) => r.origem === 'site').reduce((t, r) => t + Number(r.valor_pix || 0), 0) - devDosPagos((e) => e.r.origem === 'site')),
    devolvidoDoMes: devDosPagos(),
    estornos: estMes.map((e) => ({ data: e.data, valor: e.valor, como: e.como, resp: e.r.resp, tipo: e.r.tipo, jogo: e.r.data, inicio: e.r.inicio })),
    estornosTotal: L.round2(estMes.reduce((t, e) => t + e.valor, 0)),
    jogosQuadra: jogos.length, avulsos: jogos.filter((r) => r.tipo === 'quadra').length, fixoMensal: jogos.filter((r) => r.tipo === 'fixo').length, fixosPainel: fixos.length,
    pelosite: jogos.filter((r) => r.origem === 'site').length, pelopainel: jogos.filter((r) => r.origem === 'admin').length,
    jogadores, semInfo, horasQuadra: L.round2(horasQuadra), ocupacao: horasDisp ? Math.round(horasQuadra / horasDisp * 1000) / 10 : 0,
    eventos: eventos.map((r) => ({ data: r.data, espaco: r.espaco, resp: r.resp, valor: r.valor, pago: r.valor_pix })), eventosValor: L.round2(eventos.reduce((t, r) => t + Number(r.valor || 0), 0)),
    isentoN, isentoValor: L.round2(isentoValor),
    cancelados: canc.length, devolvido: L.round2(estMes.reduce((t, e) => t + e.valor, 0)), manutencoes: manut.length,
    ranking: Object.values(pessoas).sort((a, b) => b.jogos - a.jogos || b.horas - a.horas).slice(0, 30).map((p) => ({ ...p, pago: L.round2(p.pago) })),
    grupos: Object.values(grupos).sort((a, b) => b.vezes - a.vezes),
    alugueis: Object.values(alugueis).sort((a, b) => b.vezes - a.vezes || b.horas - a.horas).slice(0, 30).map((a) => ({ ...a, horas: L.round2(a.horas), valor: L.round2(a.valor) })),
    porDia, porHora: Object.entries(porHora).sort(), porEsporte: Object.entries(porEsporte).sort((a, b) => b[1] - a[1]),
    horasDisp: L.round2(horasDisp), diasConta: dias,
  };
  if (soTotais) return out;
  // ---- extras: comparação, ticket médio, clientes novos, antecedência, PIX dividido, quadras, horários vazios, conversão ----
  const [py, pm] = m === 1 ? [y - 1, 12] : [y, m - 1];
  const ant = await relatorioMes(c, `${py}-${String(pm).padStart(2, '0')}`, false, true);
  out.anterior = { antes: ant.antesDoInicio, mes: ant.mes, recebido: ant.recebido, jogos: ant.jogosQuadra + ant.fixosPainel, jogadores: ant.jogadores, eventos: ant.eventos.length, ocupacao: ant.ocupacao };
  const pagosQ = jogos.filter((r) => r.tipo === 'quadra' && Number(r.valor) > 0);
  out.ticket = pagosQ.length ? L.round2(pagosQ.reduce((t, r) => t + Number(r.valor), 0) / pagosQ.length) : 0;
  out.ticketHora = pagosQ.length ? L.round2(pagosQ.reduce((t, r) => t + Number(r.valor), 0) / pagosQ.reduce((t, r) => t + horas(r), 0)) : 0;
  // nomes que nunca tinham aparecido antes deste mês
  const antes = await db.all("SELECT resp, partes FROM reservas WHERE data < $1 AND tipo IN ('quadra', 'fixo') AND status IN ('confirmada', 'conflito')", [de]);
  const vistos = new Set();
  for (const r of antes) { const ps = lerPartes(r); if (ps) ps.filter((x) => !x.restante).forEach((x) => (x.nomes && x.nomes.length ? x.nomes : separaNomes(x.nome)).forEach((n) => vistos.add(titulo(n)))); else if (r.resp) vistos.add(titulo(r.resp)); }
  const nomesMes = Object.keys(pessoas);
  out.novos = nomesMes.filter((n) => !vistos.has(n)); out.recorrentes = nomesMes.length - out.novos.length;
  // antecedência: quantos dias antes do jogo reservaram pelo site
  const site = jogos.filter((r) => r.origem === 'site' && r.criado);
  const antecs = site.map((r) => (Date.parse(`${r.data}T${r.inicio}:00-04:00`) - Date.parse(r.criado)) / 864e5).filter((x) => x >= 0);
  out.antecedencia = antecs.length ? Math.round(antecs.reduce((t, x) => t + x, 0) / antecs.length * 10) / 10 : null;
  out.mesmoDia = antecs.filter((x) => x < 1).length;
  out.divididas = jogos.filter((r) => lerPartes(r)).length;
  // uso de cada quadra (horas)
  const usoQ = { 1: 0, 2: 0 };
  for (const r of jogos) String(r.quadras_num || '1').split(',').map(Number).forEach((q) => { if (usoQ[q] !== undefined) usoQ[q] += horas(r); });
  for (const f of fixos) String(f.quadrasNum || '1').split(',').map(Number).forEach((q) => { if (usoQ[q] !== undefined) usoQ[q] += (L.toMin(f.fim) - L.toMin(f.inicio)) / 60; });
  out.usoQuadra = [['Quadra 1', L.round2(usoQ[1])], ['Quadra 2', L.round2(usoQ[2])]];
  // horários mais vazios (ocupação de cada hora no mês, das 2 quadras): bons para promoção
  const ocH = {}; for (let t = L.toMin(c.abre); t < L.toMin(c.fecha); t += 60) ocH[L.toHHMM(t).slice(0, 2)] = 0;
  const marca = (ini, fim, nq) => { for (let t = L.toMin(ini); t < L.toMin(fim); t += 30) { const h = L.toHHMM(t - (t % 60)).slice(0, 2); if (ocH[h] !== undefined) ocH[h] += 0.5 * nq; } };
  for (const r of jogos) marca(r.inicio, r.fim, String(r.quadras_num || '1').split(',').length);
  for (const f of fixos) marca(f.inicio, f.fim, String(f.quadrasNum || '1').split(',').length);
  const cap = dias * c.totalQuadras;
  out.porHoraOcup = Object.entries(ocH).sort((a, b) => a[0].localeCompare(b[0])).map(([h, v]) => [`${h}h`, Math.round(v / cap * 100)]);
  // PIX gerados no site e não pagos (desistências)
  const geradosSite = rs.filter((r) => r.origem === 'site' && ['quadra', 'fixo', 'evento'].includes(r.tipo) && (!r.grupo || r.grupo === r.id));
  const naoPagos = geradosSite.filter((r) => r.status === 'pendente' && !r.pago_em && !L.ativa(r, agoraISO()));
  out.pixSite = geradosSite.length; out.pixNaoPago = naoPagos.length;
  if (csv) out.linhas = rs.filter((r) => r.tipo !== 'bloqueio' || r.manut).map((r) => ({ data: r.data, inicio: r.inicio, fim: r.fim, tipo: r.manut ? 'manutenção' : r.tipo, quadras: r.quadras_num || '', resp: r.resp || '', status: r.status, valor: r.valor, pago: r.valor_pix, origem: r.origem, obs: r.obs || '' }));
  return out;
}

// ---------- fixo mensal pelo painel (aba Fixos): reserva o mês e gera o PIX (um só, dividido, ou já pago) ----------
function mesesPainel() { const h = L.agoraLocal().data; let [y, m] = h.split('-').map(Number); const out = []; for (let i = 0; i < 3; i++) { out.push(`${y}-${String(m).padStart(2, '0')}`); m++; if (m > 12) { m = 1; y++; } } return out; }
async function cotarFixoPainel(c, mes, itens) {
  if (!mesesPainel().includes(mes)) throw Object.assign(new Error('Escolha o mês atual ou um dos próximos 2.'), { status: 400 });
  const rs = await reservasEntre(`${mes}-01`, `${mes}-31`);
  try { return L.cotarFixo(c, mes, itens, rs, agoraISO()); } catch (e) { throw Object.assign(e, { status: 400 }); }
}
async function criarFixoAdmin(b, eu) {
  const c = await cfg();
  const pagamento = ['total', 'pago'].includes(b.pagamento) ? b.pagamento : 'total';
  const resp = String(b.resp || '').trim().slice(0, 80);
  if (resp.length < 2) throw Object.assign(new Error('Informe o responsável.'), { status: 400 });
  return exclusivo(async () => {
    const cot = await cotarFixoPainel(c, String(b.mes || ''), b.itens);
    if (!cot.linhas.length || cot.total <= 0) throw Object.assign(new Error('Nenhuma data livre nesse horário. Escolha outro horário.'), { status: 409 });
    const total = cot.total;
    // divisão: igual à Nova reserva (donos que jogam não pagam; pagadores separados por PIX)
    const N = Math.max(0, Math.min(40, Math.floor(Number(b.jogadores) || 0)));
    let partes = null, valorCobrar = total, obsDiv = '';
    if (pagamento === 'total' && N > 0) {
      const donos = (Array.isArray(b.donos) ? b.donos : []).filter((x) => DONOS.includes(x)).slice(0, N);
      const por = L.round2(total / N); const pagantes = N - donos.length;
      const ps = (Array.isArray(b.partes) ? b.partes : []).map((x) => ({ nome: String(x.nome || '').trim().slice(0, 120), pessoas: Math.max(1, Math.floor(Number(x.pessoas) || 1)), nomes: (Array.isArray(x.nomes) ? x.nomes : []).map((v) => String(v || '').trim().slice(0, 40)).filter(Boolean) })).filter((x) => x.nome);
      if (ps.length && ps.reduce((t, x) => t + x.pessoas, 0) !== pagantes) throw Object.assign(new Error(`Os pagadores somam ${ps.reduce((t, x) => t + x.pessoas, 0)}, mas são ${pagantes} pagando. Confira.`), { status: 400 });
      const pagam = ps.length ? ps : (pagantes > 0 ? [{ nome: donos.includes(resp) ? 'Galera' : resp, pessoas: pagantes, nomes: [] }] : []);
      const { vp, vd } = rateioDonos(total, pagam, donos, resp);
      partes = pagam.map((x, k) => ({ nome: x.nome, pessoas: x.pessoas, ...(x.nomes.length ? { nomes: x.nomes } : {}), valor: vp[k], status: 'pendente' }));
      const agora = agoraISO(); donos.forEach((d, k) => partes.push({ nome: d, pessoas: 1, valor: vd[k], status: 'isento', pagoEm: agora, dono: d }));
      valorCobrar = L.round2(partes.filter((x) => x.status !== 'isento').reduce((t, x) => t + x.valor, 0));
      obsDiv = ` | ${N} pessoas · ${reais(por)} cada${donos.length ? ` · donos (sem PIX): ${donos.join(', ')}` : ''}`;
      if (partes.length < 2 && !donos.length) partes = null; // um pagador só: PIX normal
    }
    const grupo = uid(); const agora = agoraISO();
    const linhas = cot.linhas.sort((a, z) => a.data.localeCompare(z.data) || a.inicio.localeCompare(z.inicio));
    const [y, m] = cot.mes.split('-');
    const resumo = cot.itens.map((it) => `${it.nomeDia} ${it.inicio}-${it.fim} (${it.quadras === 2 ? '2 quadras' : it.quadra ? 'Quadra ' + it.quadra : '1 quadra'})`).join('; ');
    const status = pagamento === 'pago' ? 'confirmada' : 'pendente';
    for (let i = 0; i < linhas.length; i++) {
      const l = linhas[i]; const mestre = i === 0;
      const valor = L.round2(((L.toMin(l.fim) - L.toMin(l.inicio)) / 60) * l.quadras * cot.valorHora);
      await db.run(
        `INSERT INTO reservas (id, tipo, data, inicio, fim, quadras, espaco, resp, telefone, valor, valor_pix, status, origem, expira_em, obs, criado, quadras_num, grupo, por, cobranca, pago_em)
         VALUES ($1,'fixo',$2,$3,$4,$5,NULL,$6,$7,$8,$9,$10,'admin',$11,$12,$13,$14,$15,$16,$17,$18)`,
        [mestre ? grupo : uid(), l.data, l.inicio, l.fim, l.quadras, resp, String(b.telefone || '').slice(0, 30) || null, valor, mestre && pagamento === 'pago' ? total : 0, status,
          status === 'pendente' ? '9999-12-31T00:00:00.000Z' : null, `Fixo mensal ${m}/${y} (painel): ${resumo}${obsDiv}`, agora, l.quadras_num, grupo, quemE(eu), pagamento, pagamento === 'pago' ? agora : null],
      );
    }
    await registrar(grupo, eu, `reservou o fixo de ${m}/${y} (${linhas.length} datas, ${reais(total)})${pagamento === 'pago' ? ' já pago' : ''}`);
    const out = { id: grupo, total, valor: valorCobrar, datas: linhas.length, pagamento };
    if (pagamento === 'pago') return out;
    if (partes) {
      await db.run("UPDATE reservas SET partes = $1, mp_payment_id = 'partes' WHERE id = $2", [JSON.stringify(partes), grupo]);
      await db.run("UPDATE reservas SET mp_payment_id = 'partes' WHERE grupo = $1 AND id <> $1", [grupo]);
      const ps = await gerarPixPartesSemTrava(grupo);
      const mestre = await db.get('SELECT * FROM reservas WHERE id = $1', [grupo]);
      out.links = ps.map((x, i) => ({ nome: x.nome, pessoas: x.pessoas, valor: x.valor, dono: x.status === 'isento', link: `${BASE_PUB}/parte/${grupo}/${i}` }));
      out.mensagemGrupo = `📅 Fixo mensal ${m}/${y}\n${textoGrupo(mestre, ps)}`;
      out.acompanhar = `${BASE_PUB}/acompanhar/${grupo}`;
      return out;
    }
    const mestre = await db.get('SELECT * FROM reservas WHERE id = $1', [grupo]);
    const pix = await gerarPixPainel({ ...mestre, deBloqueio: true }, valorCobrar);
    await db.run('UPDATE reservas SET mp_payment_id = $1 WHERE grupo = $2', [pix.id, grupo]);
    out.link = `${BASE_PUB}/pagar/${grupo}`; out.valor_pix = valorCobrar;
    return out;
  });
}

async function fixosNoPeriodo(c, de, ate, reservas) {
  const out = [];
  const agora = agoraISO();
  for (let d = de; d <= ate; d = L.addDias(d, 1)) {
    const oc = L.ocupacaoDoDia(c, d, reservas, agora);
    const w = L.diaSemana(d);
    for (const f of c.fixos || []) {
      if (!f.dias.includes(w)) continue;
      const cancelado = (c.fixosCancelados || []).includes(`${d}|${f.id}`);
      const liberadas = [1, 2].filter((n) => (c.fixosCancelados || []).includes(`${d}|${f.id}|q${n}`));
      const bl = oc.blocos.find((x) => x.origem === `fixo:${f.id}`);
      out.push({ data: d, fixoId: f.id, nome: f.nome, inicio: f.inicio, fim: f.fim, quadras: f.quadras, quadrasNum: bl ? bl.courts.join(',') : (f.quadra ? String(f.quadra) : null), cancelado, liberadas, cedeAoEvento: oc.quadrasBloqueadas && !cancelado });
    }
  }
  return out;
}

// ---------- rotas ----------
async function rotear(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  // ações do painel só a partir do próprio site (bloqueia formulário de outro site usando o login de alguém)
  if (p.startsWith('/admin') && req.method !== 'GET' && req.method !== 'HEAD') {
    const og = req.headers.origin || req.headers.referer || '';
    let host = ''; try { host = og ? new URL(og).host : ''; } catch { host = 'x'; }
    if (host && host !== req.headers.host) return erro(res, 403, 'Origem não permitida.');
  }
  const q = Object.fromEntries(url.searchParams);
  const M = req.method;

  // páginas
  if (M === 'GET' && (p === '/' || p === '/index.html')) return estatico(res, 'index.html');
  if (M === 'GET' && (p === PAINEL || p === PAINEL + '/')) {
    const html = fs.readFileSync(path.join(__dirname, 'public', 'admin.html'), 'utf8').replace('/admin.webmanifest', `${PAINEL}.webmanifest`).replace("{ scope: '/admin' }", `{ scope: '${PAINEL}' }`).replace('<head>', '<head><meta name="robots" content="noindex,nofollow">');
    return send(res, 200, html, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'", 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex, nofollow' });
  }
  if (M === 'GET' && p === `${PAINEL}.webmanifest`) {
    const mf = fs.readFileSync(path.join(__dirname, 'public', 'admin.webmanifest'), 'utf8').replace(/"\/admin(\?app=1)?"/g, (_, q) => `"${PAINEL}${q || ''}"`);
    return send(res, 200, mf, { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'no-cache' });
  }
  if (M === 'GET' && p === '/admin-sw.js') return estatico(res, 'admin-sw.js');
  if (M === 'GET' && /^\/[\w.-]+\.(png|jpg|svg|ico)$/.test(p)) return estatico(res, p.slice(1));
  // acervo de fotos/vídeos e campanhas (ex.: /midia/fotos/quadra1.jpg, /promo/arenakanoa_fimdeano_01.jpg)
  if ((M === 'GET' || M === 'HEAD') && /^\/(midia|promo|img)(\/[\w-]+){0,2}\/[\w.-]+\.(jpg|png|mp4|json)$/.test(p)) return estatico(res, p.slice(1), req);
  if (M === 'GET' && p === '/saude') return send(res, 200, { ok: true });
  // limite geral da API pública por IP (a página consulta no máximo ~12 vezes por minuto)
  if (p.startsWith('/api/') && contar(`api:${ipDe(req)}`, 300, 60e3)) return erro(res, 429, 'Muitos acessos. Aguarde um minuto.');
  // link curto da mensagem do grupo: /p/237e62-4 (pagar a parte 4) e /a/237e62 (quem já pagou)
  { const mc = p.match(/^\/(p|a)\/([0-9a-f]{6})(?:-(\d{1,2}))?$/);
    if (M === 'GET' && mc) {
      // proteção contra quem fica chutando códigos: 40 links por 10 min por IP; 15 códigos inexistentes em 1h bloqueiam por 6h
      const ipL = ipDe(req);
      if ((bloqueadoAte.get(ipL) || 0) > Date.now() || contar(`link:${ipL}`, 40, 600e3)) { res.writeHead(429, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '3600' }); return res.end('Muitos acessos. Tente mais tarde.'); }
      const linhas = await db.all("SELECT id FROM reservas WHERE id LIKE $1 AND partes IS NOT NULL ORDER BY criado DESC", [`${mc[2]}%`]);
      const id = linhas[0] && linhas[0].id;
      if (!id && contar(`linkerro:${ipL}`, 15, 3600e3)) { bloqueadoAte.set(ipL, Date.now() + 6 * 3600e3); console.warn('[seguranca] IP bloqueado por chutar links curtos'); }
      const destino = !id ? '/' : mc[1] === 'a' ? `/acompanhar/${id}` : `/parte/${id}/${mc[3] || 0}`;
      res.writeHead(302, { Location: destino, 'Cache-Control': 'no-store' }); return res.end();
    } }
  if (M === 'GET' && (/^\/(pagar|saldo|acompanhar)\/[\w-]{36}$/.test(p) || /^\/parte\/[\w-]{36}\/\d{1,2}$/.test(p))) return estatico(res, 'index.html');

  // API pública
  if (M === 'GET' && p === '/api/config') {
    const c = await cfg();
    return send(res, 200, {
      valorHora: c.valorHora, reajustes: c.reajustes || [], totalQuadras: c.totalQuadras, duracoes: c.duracoes, abre: c.abre, fecha: c.fecha,
      holdMin: mp.modo() === 'manual' ? (Number(c.holdManualMin) || 180) : c.holdMin, toleranciaMin: c.toleranciaMin ?? 30, holdQuadraMin: mp.modo() === 'manual' ? (Number(c.holdManualMin) || 180) : (Number(c.holdQuadraMin) || 5), sinalEventoPct: c.sinalEventoPct, diasAntecedencia: c.diasAntecedencia, diasAntecedenciaQuadra: c.diasAntecedenciaQuadra || 30, valorHoraFixo: c.valorHoraFixo || 50, mesesFixo: L.mesesFixo(c), fixoDesde: c.fixoDesde, hoje: L.agoraLocal().data,
      segundoDia: c.segundoDia || { semana: 500, fimDeSemana: 700 },
      modoTeste: mp.modoTeste(),
      modo: mp.modo(),
    });
  }
  if (M === 'GET' && p === '/api/mes') {
    const c = await cfg();
    const ano = Number(q.ano), mes = Number(q.mes);
    if (!ano || !mes || mes < 1 || mes > 12) return erro(res, 400, 'Mês inválido.');
    const de = `${ano}-${String(mes).padStart(2, '0')}-01`;
    const ate = `${ano}-${String(mes).padStart(2, '0')}-31`;
    let filtro = null;
    if (/^\d{2}:\d{2}$/.test(q.inicio || '') && /^\d{2}:\d{2}$/.test(q.fim || '') && q.fim > q.inicio) filtro = { inicio: q.inicio, fim: q.fim, quadras: Number(q.quadras) === 2 ? 2 : 1 };
    const fer = new Set(c.feriados || []);
    return send(res, 200, { dias: L.resumoMes(c, ano, mes, await reservasEntre(de, ate), agoraISO(), filtro).map((d) => (fer.has(d.data) ? { ...d, feriado: true } : d)) });
  }
  if (M === 'GET' && p === '/api/dupla') {
    const c = await cfg(); const d = await duplaValida(c, String(q.a || ''), String(q.b || ''), agoraISO());
    return send(res, 200, d ? { livre: true, ...d } : { livre: false });
  }
  { const ms = /^\/api\/segundo-dia\/([\w-]{36})$/.exec(p);
    if (M === 'GET' && ms) {
      const c = await cfg(); const sd = await segundoDiaDe(c, ms[1], agoraISO());
      if (!sd) return send(res, 200, { dias: [] });
      return send(res, 200, { de: sd.origem.id, dataOrigem: sd.origem.data, nome: sd.origem.resp, dias: sd.dias });
    } }
  if (M === 'GET' && p === '/api/dia') {
    const c = await cfg();
    const e = L.validaData(c, q.data);
    if (e) return erro(res, 400, e);
    const rs = await reservasEntre(q.data, q.data);
    const agora = agoraISO();
    const dur = c.duracoes.includes(Number(q.dur)) ? Number(q.dur) : 60;
    const quadras = Number(q.quadras) === 2 ? 2 : 1;
    return send(res, 200, {
      data: q.data,
      fimDeSemana: L.ehFimDeSemanaOuFeriado(c, q.data),
      quadra: { dur, quadras, valorHora: L.valorHoraEm(c, q.data), valor: L.precoQuadra(c, quadras, dur, q.data), horarios: L.horariosQuadra(c, q.data, dur, quadras, rs, agora) },
      grade: L.gradeDoDia(c, L.ocupacaoDoDia(c, q.data, rs, agora)),
      totalQuadras: c.totalQuadras,
      eventos: await Promise.all(['arena', 'quiosque'].map(async (esp) => {
        const pr = L.promoDoDia(c, q.data, esp);
        if (pr) {
          const todas = await reservasEntre(pr.datas[0], pr.datas[pr.datas.length - 1]);
          const livre = pr.datas.every((d) => L.eventoDisponivel(c, d, esp, todas, agora));
          return { espaco: esp, livre, valor: pr.valor, sinal: L.round2(pr.valor * (Number(c.sinalEventoPct) || 100) / 100), promo: { titulo: pr.titulo, descricao: pr.descricao, datas: pr.datas, valorDe: pr.valorDe || null } };
        }
        if (esp === 'arena' && /^[\w-]{36}$/.test(String(q.segundo || ''))) {
          const sd = await segundoDiaDe(c, q.segundo, agora); const dd = sd && sd.dias.find((x) => x.data === q.data);
          if (dd) return { espaco: esp, livre: true, valor: dd.valor, sinal: dd.sinal, segundo: { de: sd.origem.data, cheio: dd.cheio, troca: dd.troca, cheioOrigem: dd.cheioOrigem, descOrigem: dd.descOrigem } };
        }
        const valor = L.precoEvento(c, q.data, esp);
        return { espaco: esp, livre: L.eventoDisponivel(c, q.data, esp, rs, agora), valor, sinal: L.round2(valor * (Number(c.sinalEventoPct) || 100) / 100) };
      })),
    });
  }
  { const mp2 = /^\/api\/parte\/([\w-]{36})\/(\d{1,2})$/.exec(p);
    if (M === 'GET' && mp2) { const o = await publicaParte(mp2[1], Number(mp2[2])); return o ? send(res, 200, o) : erro(res, 404, 'Link não encontrado.'); }
    const mt2 = /^\/api\/teste\/pagar-parte\/([\w-]{36})\/(\d{1,2})$/.exec(p);
    if (M === 'POST' && mt2 && mp.modoTeste()) { await aplicarParte(mt2[1], Number(mt2[2])); return send(res, 200, { ok: true }); } }
  { const ms = /^\/api\/saldo\/([\w-]{36})$/.exec(p);
    if (M === 'GET' && ms) { const o = await publicaSaldo(ms[1]); return o ? send(res, 200, o) : erro(res, 404, 'Link não encontrado.'); }
    const mt = /^\/api\/teste\/pagar-saldo\/([\w-]{36})$/.exec(p);
    if (M === 'POST' && mt && mp.modoTeste()) { await aplicarSaldo(mt[1]); return send(res, 200, { ok: true }); } }
  if (M === 'POST' && p === '/api/fixo/cotar') {
    const b = await lerJSON(req);
    const cot = await cotacaoFixo(await cfg(), String(b.mes || ''), b.itens);
    delete cot.linhas;
    return send(res, 200, cot);
  }
  if (M === 'POST' && p === '/api/reservas') {
    const body = await lerJSON(req);
    body.disp = String(req.headers['x-disp'] || '').replace(/[^\w-]/g, '').slice(0, 40) || null;
    const nova = await criarReservaSite(body, ipDe(req));
    // guarda o aparelho que gerou o PIX (para o bloqueio de quem gera e não paga)
    if (body.disp && nova && nova.id) await db.run('UPDATE reservas SET disp = $1 WHERE id = $2 OR grupo = $2 OR grupo = $3', [body.disp, nova.id, nova.grupo || nova.id]);
    return send(res, 201, nova);
  }
  let m = /^\/api\/reservas\/([\w-]{36})$/.exec(p);
  if (M === 'GET' && m) {
    let r = await db.get('SELECT * FROM reservas WHERE id = $1', [m[1]]);
    if (!r) return erro(res, 404, 'Reserva não encontrada.');
    r = await checarNoMP(r);
    if (r.partes) r = await checarPartes(r);
    if (r.status === 'pendente' && !L.ativa(r, agoraISO())) r = { ...r, status: 'expirada' };
    const out = await publicaFixo(r);
    if (out.partes) { const ps = lerPartes(r) || []; out.minhaParte = ps[0] && ps[0].status === 'pendente' ? { copia: ps[0].copia || null, qr: ps[0].qr || null, valor: ps[0].valor } : null; if (r.status === 'pendente') { out.copia = ps[0] && ps[0].copia; out.qr = ps[0] && ps[0].qr; out.valorPix = ps[0] && ps[0].valor; } }
    out.resp = String(r.resp || '').trim().split(/\s+/)[0] || undefined; // só o primeiro nome (mensagem do WhatsApp)
    return send(res, 200, out);
  }
  // quem reservou muda quem paga (fixo mensal / renovação), enquanto ninguém pagou ainda
  { const md = /^\/api\/reservas\/([\w-]{36})\/dividir$/.exec(p);
    if (M === 'POST' && md) {
      const b = await lerJSON(req);
      const out = await exclusivo(async () => {
        const r = await db.get('SELECT * FROM reservas WHERE id = $1', [md[1]]);
        if (!r || r.origem !== 'site' || r.status !== 'pendente' || !L.ativa(r, agoraISO()) || r.tipo !== 'fixo') throw Object.assign(new Error('Essa reserva não pode mais ser alterada.'), { status: 409 });
        const velhas = lerPartes(r) || [];
        if (velhas.some((x) => quitada(x)) || Number(r.valor_pix) > 0 && !velhas.length && r.pago_em) throw Object.assign(new Error('Alguém já pagou: não dá mais para mudar quem paga.'), { status: 409 });
        const rows = r.grupo ? await db.all('SELECT valor FROM reservas WHERE grupo = $1', [r.grupo]) : [r];
        const total = L.round2(rows.reduce((t, x) => t + Number(x.valor || 0), 0));
        const N = Math.floor(Number(b.jogadores) || 0);
        const ps = (Array.isArray(b.partes) ? b.partes : []).slice(0, 20).map((x, k) => {
          let n = String(x.nome || '').trim();
          let nomes = (Array.isArray(x.nomes) ? x.nomes : []).map((v) => String(v || '').trim().slice(0, 40)).filter(Boolean).slice(0, 20);
          // a 1ª linha é sempre de quem reservou (com o nome completo), mais quem estiver junto no mesmo PIX
          if (k === 0) { nomes = [r.resp, ...nomes.slice(1)]; n = nomes.length > 2 ? `${nomes.slice(0, -1).join(', ')} e ${nomes[nomes.length - 1]}` : nomes.join(' e '); }
          return { nome: n.slice(0, 120), pessoas: k === 0 ? nomes.length : Math.max(1, Math.floor(Number(x.pessoas) || 1)), ...(nomes.length ? { nomes } : {}) };
        });
        const soma = ps.reduce((t, x) => t + x.pessoas, 0);
        if (ps.length >= 2 && (N < 2 || N > 20 || soma !== N)) throw Object.assign(new Error('Confira quantas pessoas e os nomes.'), { status: 400 });
        const renov = velhas[0] && velhas[0].renov || /^Renova/.test(r.obs || '');
        if (ps.length < 2) {
          // um PIX só, no nome de quem reservou (fica como uma parte única)
          const novas = [{ nome: r.resp, pessoas: Math.max(1, N || 1), valor: total, status: 'pendente', ...(renov ? { renov: true } : {}) }];
          await db.run("UPDATE reservas SET partes = $1, mp_payment_id = 'partes', pix_copia = NULL, pix_qr = NULL, valor_pix = 0 WHERE id = $2", [JSON.stringify(novas), r.id]);
          if (r.grupo) await db.run("UPDATE reservas SET mp_payment_id = 'partes' WHERE grupo = $1 AND id <> $2", [r.grupo, r.id]);
          await gerarPixPartesSemTrava(r.id);
        } else {
          const vals = L.rateio(total, ps.map((x) => x.pessoas));
          const novas = ps.map((x, k) => ({ ...x, valor: vals[k], status: 'pendente', ...(k === 0 && renov ? { renov: true } : {}) }));
          await db.run("UPDATE reservas SET partes = $1, mp_payment_id = 'partes', pix_copia = NULL, pix_qr = NULL, valor_pix = 0 WHERE id = $2", [JSON.stringify(novas), r.id]);
          if (r.grupo) await db.run("UPDATE reservas SET mp_payment_id = 'partes' WHERE grupo = $1 AND id <> $2", [r.grupo, r.id]);
          await gerarPixPartesSemTrava(r.id);
        }
        await registrar(r.id, { nome: r.resp }, `mudou quem paga: ${ps.length >= 2 ? ps.map((x) => x.nome).join(', ') : 'um PIX só'}`);
        return r.id;
      });
      const r2 = await db.get('SELECT * FROM reservas WHERE id = $1', [out]);
      const o = await publicaFixo(r2); const ps = lerPartes(r2) || [];
      if (ps.length) { o.copia = ps[0].copia; o.qr = ps[0].qr; o.valorPix = ps[0].valor; }
      return send(res, 200, o);
    } }
  if (M === 'GET' && p === '/api/agenda') {
    // datas com evento (sem nomes) para o site e o story semanal
    const hoje = L.agoraLocal().data;
    const rs = await reservasEntre(hoje, L.addDias(hoje, 120));
    const agora = agoraISO();
    const datas = [...new Set(rs.filter((r) => (r.tipo === 'evento' || (r.tipo === 'bloqueio' && r.espaco === 'tudo')) && L.ativa(r, agora)).map((r) => r.data))];
    const c = await cfg();
    const promocoes = [];
    for (const pr of (c.promocoes || [])) {
      if (!Array.isArray(pr.datas) || !pr.datas.length || !pr.datas.every((d) => d >= hoje)) continue;
      const livre = pr.datas.every((d) => L.eventoDisponivel(c, d, pr.espaco, rs, agora));
      promocoes.push({ id: pr.id, titulo: pr.titulo, espaco: pr.espaco, datas: pr.datas, valor: pr.valor, valorDe: pr.valorDe || null, descricao: pr.descricao || '', livre });
    }
    const quadras = {};
    for (let i = 0; i < 62; i++) { const d = L.addDias(hoje, i); const o = L.ocupacaoQuadras(c, d, rs, agora); if (o > 0 && !datas.includes(d)) quadras[d] = o; }
    return send(res, 200, { atualizado: hoje, reservados: datas.sort(), promocoes, quadras }, { 'Access-Control-Allow-Origin': SITE_ORIGIN === '*' ? '*' : SITE_ORIGIN });
  }
  if (M === 'GET' && p === '/api/export') {
    if (!EXPORT_TOKEN || q.token !== EXPORT_TOKEN) return erro(res, 403, 'Sem acesso.');
    const rs = await db.all('SELECT id, tipo, data, inicio, fim, quadras, espaco, resp, telefone, email, valor, valor_pix, status, origem, mp_payment_id, pago_em, obs, criado FROM reservas ORDER BY data, inicio');
    return send(res, 200, { reservas: rs, config: await cfg() });
  }

  m = /^\/api\/teste\/pagar\/([\w-]{36})$/.exec(p);
  if (M === 'POST' && m && mp.modoTeste()) {
    const r = await db.get('SELECT * FROM reservas WHERE id = $1', [m[1]]);
    if (!r) return erro(res, 404, 'Reserva não encontrada.');
    await aplicarPagamento(r, { status: 'approved', pagoEm: agoraISO() });
    return send(res, 200, { ok: true });
  }

  // webhook do Mercado Pago
  if (M === 'POST' && p === '/webhooks/mp') {
    const body = await lerJSON(req).catch(() => ({}));
    const id = q['data.id'] || (body.data && body.data.id) || q.id;
    const tipo = q.type || body.type || q.topic;
    if (!id || (tipo && tipo !== 'payment')) return send(res, 200, { ok: true });
    if (!mp.assinaturaValida(req.headers, String(id))) return erro(res, 401, 'assinatura inválida');
    try {
      const pg = await mp.consultar(String(id));
      const mpar = pg && pg.ref && /^parte-([\w-]{36})-(\d{1,2})-\d+$/.exec(String(pg.ref));
      if (mpar) {
        if (pg.status === 'approved') {
          const r = await db.get('SELECT partes FROM reservas WHERE id = $1', [mpar[1]]);
          const x = r && (lerPartes(r) || [])[Number(mpar[2])];
          if (x && x.pixId === pg.id) await aplicarParte(mpar[1], Number(mpar[2]), pg.pagoEm);
        }
      } else if (pg && pg.ref && String(pg.ref).startsWith('saldo-')) {
        if (pg.status === 'approved') await aplicarSaldo(String(pg.ref).slice(6), pg.pagoEm);
        else if (ESTORNO.includes(pg.status)) await aplicarEstornoSaldo(String(pg.ref).slice(6), pg);
      } else if (pg && pg.ref) {
        const r = await db.get('SELECT * FROM reservas WHERE id = $1', [pg.ref]);
        if (r && r.mp_payment_id === pg.id) { await aplicarPagamento(r, pg); await aplicarEstorno(r, pg); }
      }
    } catch (e) { console.error('[webhook]', e.message); return erro(res, 500, 'falha ao consultar'); }
    return send(res, 200, { ok: true });
  }

  // admin
  if (M === 'POST' && p === '/admin/login') {
    const b = await lerJSON(req);
    if (limitado(`login:${ipDe(req)}`, 10, 900e3)) return erro(res, 429, 'Muitas tentativas. Aguarde 15 minutos.');
    let u = await db.get('SELECT * FROM usuarios WHERE login = $1', [normLogin(b.usuario)]);
    // 3 senhas erradas seguidas: usuário bloqueado por 5h (ou até o administrador desbloquear).
    // O administrador principal é bloqueado só no aparelho que errou, para ninguém conseguir trancar ele de fora.
    const dono = u && u.id === await idDono();
    const chaveDono = dono ? `bloq-dono:${ipDe(req)}` : null;
    if (u) {
      const ate = dono ? Math.max(bloqDono.get(chaveDono) || 0, travaDonoAte) : (u.bloqueado_ate ? Date.parse(u.bloqueado_ate) : 0);
      if (ate && ate > Date.now()) return erro(res, 423, `Usuário bloqueado por excesso de senhas erradas. Tente depois das ${new Date(ate).toLocaleTimeString('pt-BR', { timeZone: 'America/Campo_Grande', hour: '2-digit', minute: '2-digit' })} ou peça ao administrador para desbloquear.`);
    }
    if (u && senhaPendente(u.hash)) {
      // o primeiro acesso vale por 72h depois de criar/zerar; depois disso o administrador precisa zerar de novo
      const [dataP, codP] = String(u.hash || '').slice(9).split('|');
      const desde = u.hash ? Date.parse(dataP) : Date.parse(u.criado);
      if (!(Date.now() - desde < 72 * 3600e3)) return erro(res, 401, 'O prazo para criar a senha venceu. Peça ao administrador para zerar a senha de novo.');
      // sem o código que o administrador passou, ninguém cria a senha no lugar da pessoa
      const codDig = crypto.createHash('sha256').update(String(b.codigo || '').trim()).digest('hex');
      if (!codP || !b.codigo) return send(res, 409, { erro: 'Primeiro acesso: digite o código de 6 números que o administrador te passou.', codigo: 'primeiro_acesso_codigo' });
      if (!crypto.timingSafeEqual(Buffer.from(codDig), Buffer.from(codP))) {
        const n = somaFalha(u.id);
        if (n >= 3) { falhasUsu.delete(u.id); await db.run('UPDATE usuarios SET falhas = 0, bloqueado_ate = $1 WHERE id = $2', [new Date(Date.now() + 5 * 3600e3).toISOString(), u.id]); avisos.enviar(`🚨 *Painel: código de primeiro acesso errado 3 vezes* no usuário ${u.login}. Bloqueado por 5h.`).catch(() => {}); return erro(res, 423, 'Código errado 3 vezes: bloqueado por 5 horas.'); }
        return send(res, 409, { erro: `Código de primeiro acesso incorreto. Restam ${3 - n} tentativa${3 - n === 1 ? '' : 's'}.`, codigo: 'primeiro_acesso_codigo' });
      }
      // primeiro acesso (ou senha zerada): a senha digitada vira a senha da pessoa, depois de confirmada
      const nova = String(b.senha || '');
      if (nova.length < 8) return send(res, 409, { erro: 'Primeiro acesso: crie sua senha com pelo menos 8 caracteres.', codigo: 'primeiro_acesso' });
      if (b.confirma === undefined) return send(res, 409, { erro: 'Primeiro acesso: digite a senha de novo para confirmar.', codigo: 'primeiro_acesso' });
      if (b.confirma !== nova) return send(res, 409, { erro: 'As duas senhas não são iguais. Tente de novo.', codigo: 'primeiro_acesso' });
      const r = await db.run('UPDATE usuarios SET hash = $1 WHERE id = $2 AND hash = $3', [hashSenha(nova), u.id, u.hash]);
      if (!r.changes) return erro(res, 409, 'Tente de novo.');
      u = await db.get('SELECT * FROM usuarios WHERE id = $1', [u.id]);
    } else if (!u || !confereSenha(b.senha || '', u.hash)) {
      if (u) {
        if (dono) {
          // além do limite por aparelho, um limite geral: 10 senhas erradas em 1h (de qualquer lugar) travam o login do administrador por 1h
          const ag = Date.now(); falhasDonoGeral = falhasDonoGeral.filter((t) => ag - t < 3600e3); falhasDonoGeral.push(ag);
          if (falhasDonoGeral.length === 5) avisos.enviar(`⚠️ *Painel: 5 senhas erradas no usuário administrador na última hora.* Se não foi você, alguém está tentando entrar.`).catch(() => {});
          if (falhasDonoGeral.length >= 10) { travaDonoAte = ag + 3600e3; falhasDonoGeral = []; avisos.enviar(`🚨 *Painel: 10 senhas erradas no administrador em 1 hora.* O login do administrador ficou travado por 1 hora (quem já está logado continua).`).catch(() => {}); return erro(res, 423, 'Muitas senhas erradas. Login travado por 1 hora.'); }
          const n = somaFalha(chaveDono);
          if (n >= 3) { bloqDono.set(chaveDono, Date.now() + 5 * 3600e3); falhasUsu.delete(chaveDono); return erro(res, 423, 'Senha errada 3 vezes: bloqueado por 5 horas neste aparelho.'); }
          return erro(res, 401, `Usuário ou senha incorretos. Restam ${3 - n} tentativa${3 - n === 1 ? '' : 's'}.`);
        }
        const n = somaFalha(u.id);
        if (n >= 3) {
          falhasUsu.delete(u.id);
          await db.run('UPDATE usuarios SET falhas = 0, bloqueado_ate = $1 WHERE id = $2', [new Date(Date.now() + 5 * 3600e3).toISOString(), u.id]);
          avisos.enviar(`🚨 *Painel: senha errada 3 vezes no usuário ${u.login}* (${aparelhoDe(req)}). Bloqueado por 5h.`).catch(() => {});
          return erro(res, 423, 'Senha errada 3 vezes: usuário bloqueado por 5 horas. O administrador pode desbloquear antes.');
        }
        return erro(res, 401, `Usuário ou senha incorretos. Restam ${3 - n} tentativa${3 - n === 1 ? '' : 's'}.`);
      }
      return erro(res, 401, 'Usuário ou senha incorretos.');
    }
    if (dono) { falhasUsu.delete(chaveDono); bloqDono.delete(chaveDono); }
    else { falhasUsu.delete(u.id); await db.run('UPDATE usuarios SET falhas = 0, bloqueado_ate = NULL WHERE id = $1', [u.id]); }
    const seguro = (req.headers['x-forwarded-proto'] || '') === 'https' ? '; Secure' : '';
    // aparelhos conhecidos de cada usuário: só avisa no WhatsApp quando entra por um aparelho novo
    const mD = /(?:^|;\s*)adm_disp=([a-f0-9-]{36})/.exec(req.headers.cookie || ''); const disp = mD ? mD[1] : uid();
    let conhecidos = []; try { conhecidos = JSON.parse(u.aparelhos || '[]'); } catch {}
    const hd = crypto.createHash('sha256').update(disp).digest('hex').slice(0, 24);
    if (!conhecidos.includes(hd)) {
      if (conhecidos.length) avisos.enviar(`🔐 *Aparelho novo entrou no painel:* ${u.nome || u.login} · ${new Date().toLocaleString('pt-BR', { timeZone: 'America/Campo_Grande', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })} · ${aparelhoDe(req)}\nSe não foi essa pessoa, troque a senha dela em Usuários (ou use "Desconectar todos os usuários").`).catch(() => {});
      conhecidos = [...conhecidos, hd].slice(-12);
      await db.run('UPDATE usuarios SET aparelhos = $1 WHERE id = $2', [JSON.stringify(conhecidos), u.id]);
    }
    return send(res, 200, { ok: true, nome: u.nome }, { 'Set-Cookie': [`adm=${encodeURIComponent(cookieSessao(u.id, u.hash, u.sessao))}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${30 * 86400}${seguro}`, `adm_disp=${disp}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${5 * 365 * 86400}${seguro}`] });
  }
  if (M === 'POST' && p === '/admin/logout') return send(res, 200, { ok: true }, { 'Set-Cookie': 'adm=; Path=/; Max-Age=0' });

  if (p.startsWith('/admin/api/')) {
    const eu = await usuarioDaSessao(req);
    if (!eu) return erro(res, 401, 'Faça login.');
    if (M === 'GET' && p === '/admin/api/avisos') return send(res, 200, await lerAvisos());
    if (M === 'PUT' && p === '/admin/api/avisos') {
      const b = await lerJSON(req);
      const lista = (Array.isArray(b.lista) ? b.lista : []).slice(0, 10).map((d) => ({ nome: String(d.nome || '').slice(0, 40), fone: avisos.normFone(d.fone), chave: String(d.chave || '').trim().slice(0, 40) })).filter((d) => d.fone.length >= 12 && d.chave);
      const json = JSON.stringify(lista);
      const r = await db.run('UPDATE config SET valor = $1 WHERE chave = $2', [json, 'avisos']);
      if (!r.changes) await db.run('INSERT INTO config (chave, valor) VALUES ($1, $2)', ['avisos', json]);
      avisos.setDestinos(lista);
      return send(res, 200, lista);
    }
    if (M === 'POST' && p === '/admin/api/renovar-agora') { await exclusivo(verificarRenovacoes); return send(res, 200, await lerRenov()); }
    if (M === 'POST' && p === '/admin/api/teste-aviso') return send(res, 200, await avisos.enviar('✅ Teste de aviso da Arena Kanoa: os avisos de reserva vão chegar aqui no WhatsApp.'));
    const souDono = eu.id === await idDono();
    if (M === 'GET' && p === '/admin/api/eu') return send(res, 200, { ...eu, dono: souDono, modo: mp.modo() });
    if (M === 'GET' && p === '/admin/api/backup') {
      if (!souDono) throw soDono();
      const dados = { gerado: agoraISO(), reservas: await db.all('SELECT * FROM reservas ORDER BY data, inicio'), usuarios: await db.all('SELECT * FROM usuarios'), config: await db.all('SELECT * FROM config') };
      return send(res, 200, dados, { 'Content-Disposition': `attachment; filename="arena-kanoa-backup-${agoraISO().slice(0, 10)}.json"` });
    }
    if (M === 'GET' && p === '/admin/api/usuarios') {
      const dono = await idDono();
      const us = await db.all('SELECT id, login, nome, criado, hash, bloqueado_ate FROM usuarios ORDER BY criado');
      return send(res, 200, us.map((u) => ({ id: u.id, login: u.login, nome: u.nome, criado: u.criado, dono: u.id === dono, semSenha: senhaPendente(u.hash), bloqueado: u.bloqueado_ate && Date.parse(u.bloqueado_ate) > Date.now() ? u.bloqueado_ate : null })));
    }
    if (M === 'POST' && p === '/admin/api/usuarios') {
      if (!souDono) throw soDono();
      const b = await lerJSON(req);
      return send(res, 201, await criarUsuario(b.login, b.nome, ''));
    }
    m = /^\/admin\/api\/usuarios\/([\w-]{36})\/desbloquear$/.exec(p);
    if (M === 'POST' && m) {
      if (!souDono) throw soDono();
      await db.run('UPDATE usuarios SET falhas = 0, bloqueado_ate = NULL WHERE id = $1', [m[1]]);
      return send(res, 200, { ok: true });
    }
    m = /^\/admin\/api\/usuarios\/([\w-]{36})\/zerar-senha$/.exec(p);
    if (M === 'POST' && m) {
      if (!souDono) throw soDono();
      if (m[1] === eu.id) return erro(res, 400, 'Para a sua senha, use "Trocar minha senha".');
      const codigo = novoCodigo();
      await db.run('UPDATE usuarios SET hash = $1, sessao = $2 WHERE id = $3', [marcaPendente(codigo), uid(), m[1]]);
      return send(res, 200, { ok: true, codigo });
    }
    m = /^\/admin\/api\/usuarios\/([\w-]{36})$/.exec(p);
    if (M === 'DELETE' && m && !souDono) throw soDono();
    if (M === 'DELETE' && m) {
      if (m[1] === eu.id) return erro(res, 400, 'Você não pode remover o seu próprio usuário.');
      await db.run('DELETE FROM usuarios WHERE id = $1', [m[1]]);
      return send(res, 200, { ok: true });
    }
    if (M === 'POST' && p === '/admin/api/senha') {
      const b = await lerJSON(req);
      const u = await db.get('SELECT * FROM usuarios WHERE id = $1', [eu.id]);
      if (!confereSenha(b.atual || '', u.hash)) return erro(res, 400, 'Senha atual incorreta.');
      if (String(b.nova || '').length < 8) return erro(res, 400, 'A senha nova precisa ter pelo menos 8 caracteres.');
      const novoHash = hashSenha(b.nova); const novaSessao = uid();
      await db.run('UPDATE usuarios SET hash = $1, sessao = $2 WHERE id = $3', [novoHash, novaSessao, eu.id]);
      const seguro = (req.headers['x-forwarded-proto'] || '') === 'https' ? '; Secure' : '';
      return send(res, 200, { ok: true }, { 'Set-Cookie': `adm=${encodeURIComponent(cookieSessao(eu.id, novoHash, novaSessao))}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${30 * 86400}${seguro}` });
    }
    // "Sair de todos os aparelhos": troca a versão de sessão; todo mundo logado com esse usuário (ou com todos, se for o administrador pedindo) precisa entrar de novo
    if (M === 'POST' && p === '/admin/api/sair-todos') {
      const b = await lerJSON(req);
      if (b.todos && souDono) await db.run('UPDATE usuarios SET sessao = $1', [uid()]);
      else await db.run('UPDATE usuarios SET sessao = $1 WHERE id = $2', [uid(), eu.id]);
      avisos.enviar(`🔒 *Painel:* ${eu.nome || eu.login} desconectou ${b.todos && souDono ? 'todos os usuários de todos os aparelhos' : 'o próprio usuário de todos os aparelhos'}.`).catch(() => {});
      return send(res, 200, { ok: true }, { 'Set-Cookie': 'adm=; Path=/; Max-Age=0' });
    }
    const c = await cfg();
    if (M === 'GET' && p === '/admin/api/reservas') {
      const de = q.de || L.agoraLocal().data;
      const ate = q.ate || L.addDias(de, 60);
      const rs = await reservasEntre(de, ate);
      const agora = agoraISO();
      // quadra efetiva de cada reserva (as antigas sem quadra definida são distribuídas como no site)
      const efetiva = {};
      for (const d of [...new Set(rs.map((r) => r.data))]) for (const bl of L.ocupacaoDoDia(c, d, rs, agora).blocos) efetiva[bl.origem] = bl.courts.join(',');
      const lista = rs.map((r) => ({ ...r, pix_qr: undefined, quadras_num: r.quadras_num || efetiva[r.id] || null, status: r.status === 'pendente' && !L.ativa(r, agora) ? 'expirada' : r.status }));
      return send(res, 200, { reservas: lista, fixos: await fixosNoPeriodo(c, de, ate, rs), modoTeste: mp.modoTeste() });
    }
    // relatório "Recebido no PIX": o que foi pago de verdade (Mercado Pago) nos últimos N dias, pela data do pagamento
    if (M === 'GET' && p === '/admin/api/relatorio-ano') {
      const ano = /^\d{4}$/.test(q.ano || '') ? q.ano : L.agoraLocal().data.slice(0, 4);
      return send(res, 200, await relatorioAno(c, ano));
    }
    if (M === 'GET' && p === '/admin/api/relatorio') {
      const mes = /^\d{4}-\d{2}$/.test(q.mes || '') ? q.mes : L.agoraLocal().data.slice(0, 7);
      return send(res, 200, await relatorioMes(c, mes, q.csv === '1'));
    }
    if (M === 'GET' && p === '/admin/api/recebidos') {
      const dias = Math.max(1, Math.min(365, Number(q.dias) || 60));
      const desde = new Date(Math.max(Date.now() - dias * 864e5, Date.parse(`${c.relatorioDesde || RELATORIO_DESDE}T00:00:00-04:00`))).toISOString();
      const rs0 = await db.all("SELECT * FROM reservas WHERE pago_em IS NOT NULL AND pago_em >= $1 AND valor_pix > 0 ORDER BY pago_em DESC", [desde]);
      const est = await estornosTodos(); const devPor = {}; for (const e of est) devPor[e.grupo] = L.round2((devPor[e.grupo] || 0) + e.valor);
      // desconta o que foi devolvido; pagamento devolvido inteiro some da lista
      const rs = rs0.map((r) => ({ ...r, valor_pix: L.round2(Number(r.valor_pix) - (devPor[r.grupo || r.id] || 0)), devolvido: devPor[r.grupo || r.id] || 0 })).filter((r) => r.valor_pix > 0.009);
      return send(res, 200, { dias, reservas: rs.map((r) => ({ id: r.id, tipo: r.tipo, data: r.data, inicio: r.inicio, fim: r.fim, espaco: r.espaco, quadras_num: r.quadras_num, resp: r.resp, origem: r.origem, valor: r.valor, valor_pix: r.valor_pix, devolvido: r.devolvido, pago_em: r.pago_em, status: r.status })) });
    }
    if (M === 'POST' && p === '/admin/api/reservas') {
      const nova = await criarReservaAdmin(await lerJSON(req), eu);
      if (nova && nova.tipo === 'evento' && nova.status === 'confirmada') avisarFixosDoEvento(nova).catch(() => {});
      if (nova && !nova.manut) comNumero(nova).then((nv) => avisos.enviar(avisos.textoPainel({ ...nv, editado: nova.editado }, nova.status === 'confirmada' && nova.tipo !== 'bloqueio' && nova.cobranca !== 'sem' ? 'pago' : 'aguardando', quemE(eu)))).catch(() => {});
      return send(res, 201, nova);
    }
    m = /^\/admin\/api\/reservas\/([\w-]{36})$/.exec(p);
    if (M === 'POST' && m) {
      const b = await lerJSON(req);
      const r = await db.get('SELECT * FROM reservas WHERE id = $1', [m[1]]);
      if (!r) return erro(res, 404, 'Reserva não encontrada.');
      if (b.acao === 'extra') {
        // tempo extra: nova cobrança logo depois do horário da reserva, para as pessoas que ficaram (com os mesmos PIX separados)
        if (!['quadra', 'fixo'].includes(r.tipo) || !r.fim) return erro(res, 400, 'Só dá para cobrar tempo extra de reserva de quadra.');
        const min = Math.round(Number(b.minutos) || 0); if (min < 30 || min > 240 || min % 30) return erro(res, 400, 'Escolha o tempo extra (de 30 min a 4h).');
        const qs = String(b.quadras_num || r.quadras_num || '1').split(',').map(Number).filter((q) => q === 1 || q === 2);
        const ini = L.toMin(r.fim); const fim = ini + min;
        if (fim > 24 * 60) return erro(res, 400, 'O tempo extra passa da meia-noite.');
        const nova = await criarReservaAdmin({ tipo: 'quadra', data: r.data, inicio: L.toHHMM(ini), fim: L.toHHMM(fim), quadras: qs.length, quadras_num: qs.join(','), resp: r.resp, telefone: r.telefone,
          pagamento: 'total', jogadores: b.jogadores, donos: b.donos, partes: b.partes, obs: `Tempo extra da reserva de ${r.inicio}–${r.fim}`, extraDe: r.id }, eu);
        await registrar(r.id, eu, `cobrou tempo extra de ${min >= 60 ? `${Math.floor(min / 60)}h${min % 60 ? '30' : ''}` : '30 min'} (${qs.length === 2 ? 'Quadras 1 e 2' : 'Quadra ' + qs[0]}): ${reais(nova.valor)}`);
        return send(res, 201, nova);
      }
      if (b.acao === 'parte_nome') {
        // corrige o nome de um PIX (ex.: saiu "Galera" e era a Jessica); vale para o ranking
        const ps = lerPartes(r) || []; const i = Number(b.parte); const x = ps[i];
        if (!x) return erro(res, 400, 'PIX não encontrado.');
        const nomes = String(b.nome || '').split(/\s*(?:,|\be\b)\s*/).map((n) => n.trim().slice(0, 40)).filter(Boolean);
        if (!nomes.length) return erro(res, 400, 'Escreva o nome.');
        const antes = x.nome; x.nome = nomes.length > 2 ? `${nomes.slice(0, -1).join(', ')} e ${nomes[nomes.length - 1]}` : nomes.join(' e '); x.nomes = nomes;
        await db.run('UPDATE reservas SET partes = $1 WHERE id = $2', [JSON.stringify(ps), r.id]);
        await registrar(r.id, eu, `trocou o nome do PIX "${antes}" para "${x.nome}"`);
        return send(res, 200, { ok: true });
      }
      if (b.acao === 'parte_pago') { await aplicarParte(r.id, Number(b.parte), agoraISO(), eu); return send(res, 200, { ok: true }); }
      if (b.acao === 'cancelar') { await db.run("UPDATE reservas SET status = 'cancelada' WHERE id = $1", [r.id]); await registrar(r.id, eu, 'cancelou'); }
      else if (b.acao === 'devolver') {
        // cancela este dia e devolve o valor dele no PIX (fixo mensal: devolve só o valor do dia)
        if (r.status !== 'confirmada' || !r.mp_payment_id || r.mp_payment_id === 'partes' || r.origem !== 'site') return erro(res, 400, 'Só dá para devolver PIX de reserva paga pelo site.');
        const valor = L.round2(Number(r.valor) || 0);
        if (valor <= 0) return erro(res, 400, 'Essa reserva não tem valor para devolver.');
        const dev = await mp.devolver(r.mp_payment_id, valor, `dev-${r.id}`);
        await db.run("UPDATE reservas SET status = 'cancelada', obs = $1 WHERE id = $2", [[r.obs, `Cancelada e PIX de ${reais(valor)} devolvido${dev.teste ? ' (teste)' : ''}`].filter(Boolean).join(' | '), r.id]);
        await registrar(r.id, eu, `cancelou e devolveu ${reais(valor)} no PIX${dev.teste ? ' (teste)' : ''}`);
        avisos.enviar(`↩️ *PIX devolvido: ${reais(valor)}*\n${r.resp} · ${r.data.slice(8)}/${r.data.slice(5, 7)} · ${r.inicio} às ${r.fim}\nHorário liberado. (por ${quemE(eu)})`).catch(() => {});
        return send(res, 200, { ok: true, valor });
      }
      else if (b.acao === 'devolver_donos') {
        // donos que jogaram numa reserva paga inteira por outra pessoa: devolve a parte deles no PIX de quem pagou
        if (r.status !== 'confirmada' || !r.mp_payment_id || r.mp_payment_id === 'partes' || !(Number(r.valor_pix) > 0)) return erro(res, 400, 'Só dá para devolver em reserva paga num PIX só.');
        const N = Math.floor(Number(b.jogadores) || 0); if (N < 2 || N > 40) return erro(res, 400, 'Diga quantas pessoas jogaram.');
        const ja = (r.historico || '').split('\n').map((l) => (/parte de (\S+) \(dono\)/.exec(l) || [])[1]).filter(Boolean);
        const donos = [...new Set((Array.isArray(b.donos) ? b.donos : []).filter((d) => DONOS.includes(d) && !ja.includes(d)))];
        if (!donos.length) return erro(res, 400, 'A parte desses donos já foi devolvida.');
        const por = Math.floor(Number(r.valor) * 100 / N) / 100; const valor = L.round2(por * donos.length);
        const devolvido = (r.historico || '').split('\n').reduce((t, l) => { const mm = /devolveu (R\$\s?[\d.]+,\d{2}) no PIX/.exec(l); return t + (mm ? numBR(mm[1]) : 0); }, 0);
        if (valor > Number(r.valor_pix) - devolvido + 0.001) return erro(res, 400, 'O valor passa do que foi pago no PIX.');
        const dev = await mp.devolver(r.mp_payment_id, valor, `donos-${r.id}-${donos.join('-')}`);
        for (const d of donos) await registrar(r.id, eu, `devolveu ${reais(por)} no PIX · parte de ${d} (dono) · ${N} jogaram${dev.teste ? ' (teste)' : ''}`);
        avisos.enviar(`↩️ *PIX devolvido: ${reais(valor)}* (parte dos donos)\n${r.resp} · ${r.data.slice(8)}/${r.data.slice(5, 7)} · ${r.inicio} às ${r.fim}\n${N} jogaram · ${reais(por)} cada · donos: ${donos.join(', ')} (por ${quemE(eu)})`).catch(() => {});
        return send(res, 200, { ok: true, valor, por, donos });
      }
      else if (b.acao === 'remarcar') {
        // muda o dia/horário mantendo a duração e o número de quadras (o valor pago continua o mesmo)
        if (!['confirmada', 'pendente'].includes(r.status) || !r.inicio) return erro(res, 400, 'Essa reserva não pode ser remarcada.');
        const data = String(b.data || ''); const ini = String(b.inicio || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(data) || !/^\d{2}:\d{2}$/.test(ini)) return erro(res, 400, 'Escolha o novo dia e horário.');
        const dur = L.toMin(r.fim) - L.toMin(r.inicio); const fim = L.toMin(ini) + dur;
        const fimH = `${String(Math.floor(fim / 60)).padStart(2, '0')}:${String(fim % 60).padStart(2, '0')}`;
        const novo = await exclusivo(async () => {
          const outras = (await reservasEntre(data, data)).filter((x) => x.id !== r.id);
          const oc = L.ocupacaoDoDia(c, data, outras, agoraISO());
          const qs = oc.quadrasBloqueadas ? null : L.escolherQuadras(c, oc, L.toMin(ini), fim, Number(r.quadras) || 1);
          if (!qs) return null;
          await db.run('UPDATE reservas SET data = $1, inicio = $2, fim = $3, quadras_num = $4 WHERE id = $5', [data, ini, fimH, qs.join(','), r.id]);
          return qs;
        });
        if (!novo) return erro(res, 409, 'Esse horário não está livre. Escolha outro.');
        const de = `${r.data.slice(8)}/${r.data.slice(5, 7)} ${r.inicio}`; const para = `${data.slice(8)}/${data.slice(5, 7)} ${ini} (Quadra ${novo.join(' e ')})`;
        await registrar(r.id, eu, `remarcou de ${de} para ${para}`);
        return send(res, 200, { ok: true, de, para, telefone: r.telefone, resp: r.resp });
      }
      else if (b.acao === 'confirmar') {
        await db.run("UPDATE reservas SET status = 'confirmada', pago_em = COALESCE(pago_em, $1) WHERE id = $2", [agoraISO(), r.id]);
        if (r.grupo) await db.run("UPDATE reservas SET status = 'confirmada', pago_em = COALESCE(pago_em, $1) WHERE grupo = $2", [agoraISO(), r.grupo]);
        if (r.status !== 'confirmada') avisarFixosDoEvento({ ...r, status: 'confirmada' }).catch(() => {});
        await registrar(r.id, eu, 'marcou como pago');
        if (r.status !== 'confirmada' && r.tipo !== 'bloqueio') comNumero({ ...r, status: 'confirmada' }).then((nv) => avisos.enviar(avisos.textoPainel(nv, 'marcou', quemE(eu)))).catch(() => {});
      }
      else if (b.acao === 'simular_pago' && mp.modoTeste()) await aplicarPagamento(r, { status: 'approved', pagoEm: agoraISO() });
      else if (b.acao === 'obs') { await db.run('UPDATE reservas SET obs = $1 WHERE id = $2', [String(b.obs || '').slice(0, 400), r.id]); await registrar(r.id, eu, 'editou a observação'); }
      else if (b.acao === 'gerar_pix') {
        // "a receber" com PIX manual (ou o de 24h antes, adiantado): gera agora o PIX do valor todo (ou os da galera, se já estava dividido)
        if (r.status !== 'pendente' || r.tipo === 'bloqueio') return erro(res, 400, 'Essa reserva não está aguardando pagamento.');
        if (!(Number(r.valor) > 0)) return erro(res, 400, 'A reserva está sem valor: edite o valor antes.');
        if (Date.parse(`${r.data}T${r.inicio || '23:59'}:00-04:00`) < Date.now()) r.deBloqueio = true;
        if (lerPartes(r)) {
          const partes = await gerarPixPartes(r.id);
          await registrar(r.id, eu, 'gerou os PIX da galera');
          return send(res, 200, { ok: true, links: partes.map((x, i) => ({ nome: x.nome, pessoas: x.pessoas, valor: x.valor, dono: x.status === 'isento', link: `${BASE_PUB}/parte/${r.id}/${i}` })), mensagemGrupo: textoGrupo(r, partes), acompanhar: `${BASE_PUB}/acompanhar/${r.id}` });
        }
        const falta = L.round2(Number(r.valor));
        const novo = !!r.mp_payment_id;
        await gerarPixPainel(r, falta);
        await registrar(r.id, eu, `${novo ? 'gerou um PIX novo' : 'gerou o PIX'} de ${reais(falta)} (vale 7 dias)`);
        return send(res, 200, { ok: true, link: `${BASE_PUB}/pagar/${r.id}`, valor: falta });
      }
      else if (b.acao === 'editar') {
        // tela "Editar reserva": nome, telefone, esporte, valor e observação de uma vez (dia e horário ficam no Remarcar)
        const mud = []; const set = {};
        const nome = String(b.resp ?? r.resp ?? '').trim().slice(0, 80); if (!nome) return erro(res, 400, 'Escreva o nome.');
        if (nome !== (r.resp || '')) { set.resp = nome; mud.push(`nome: ${r.resp || '—'} → ${nome}`); }
        const tel = String(b.telefone ?? r.telefone ?? '').replace(/[^\d+]/g, '').slice(0, 20);
        if (tel !== (r.telefone || '')) { set.telefone = tel || null; mud.push(`telefone: ${r.telefone || '—'} → ${tel || '—'}`); }
        if (r.tipo === 'quadra' && b.esporte && L.ESPORTES[b.esporte] && b.esporte !== (r.esporte || 'beach')) {
          const regra = await regraEsportePainel(c, r, b.esporte, r.id);
          if ((regra.bloqueio || regra.aviso) && !b.confirmaEsporte) return send(res, 409, { erro: regra.msg, codigo: 'esporte_aviso' });
          set.esporte = b.esporte; mud.push(`esporte: ${L.ESPORTES[r.esporte || 'beach']} → ${L.ESPORTES[b.esporte]}`);
        }
        if (b.valor !== undefined && b.valor !== '' && r.tipo !== 'bloqueio') {
          const v = L.round2(Number(String(b.valor).replace(',', '.')));
          if (!(v >= 0) || v > 100000) return erro(res, 400, 'Valor inválido.');
          if (Math.abs(v - Number(r.valor)) > 0.004) {
            set.valor = v; mud.push(`valor: ${reais(r.valor)} → ${reais(v)}`);
            const sal = await lerSaldos();
            const alvo = r.grupo ? (await db.get('SELECT id FROM reservas WHERE grupo = $1 AND valor_pix > 0', [r.grupo]) || r).id : r.id;
            if (sal[alvo] && sal[alvo].status !== 'pago') { delete sal[alvo]; await salvarSaldos(sal); }
          }
        }
        if (b.obs !== undefined) { const o = String(b.obs).trim().slice(0, 300); if (o !== (r.obs || '')) { set.obs = o || null; mud.push('observação'); } }
        const cols = Object.keys(set);
        if (cols.length) {
          await db.run(`UPDATE reservas SET ${cols.map((k, i) => `${k} = $${i + 1}`).join(', ')} WHERE id = $${cols.length + 1}`, [...cols.map((k) => set[k]), r.id]);
          await registrar(r.id, eu, `editou: ${mud.join(' · ')}`);
        }
        return send(res, 200, { ok: true, mudou: mud });
      }
      else if (b.acao === 'valor') {
        // valor combinado / desconto depois da reserva feita (não mexe no que já foi pago de sinal)
        const v = L.round2(Number(String(b.valor).replace(',', '.')));
        if (!(v >= 0) || v > 100000) return erro(res, 400, 'Valor inválido.');
        await db.run('UPDATE reservas SET valor = $1 WHERE id = $2', [v, r.id]);
        await registrar(r.id, eu, `mudou o valor de ${reais(r.valor)} para ${reais(v)}`);
        // se o link do restante já tinha sido gerado e ainda não foi pago, descarta: o próximo sai com a diferença nova
        const sal = await lerSaldos();
        const alvo = r.grupo ? (await db.get('SELECT id FROM reservas WHERE grupo = $1 AND valor_pix > 0', [r.grupo]) || r).id : r.id;
        if (sal[alvo] && sal[alvo].status !== 'pago') { delete sal[alvo]; await salvarSaldos(sal); }
      }
      else return erro(res, 400, 'Ação inválida.');
      return send(res, 200, { ok: true });
    }
    // manutenção: bloqueia Quadra 1, Quadra 2 ou a Arena toda (dia todo ou algumas horas), com o motivo.
    // Devolve quem já estava marcado nesse horário para remarcar, devolver o PIX ou cancelar.
    if (M === 'POST' && p === '/admin/api/manutencao') {
      const b = await lerJSON(req);
      const motivo = String(b.motivo || '').trim().slice(0, 200);
      if (motivo.length < 3) return erro(res, 400, 'Escreva o motivo da manutenção.');
      const alvo = ['q1', 'q2', 'q12', 'arena'].includes(b.alvo) ? b.alvo : null;
      if (!alvo) return erro(res, 400, 'Escolha o que bloquear.');
      const de = String(b.data || ''); const ate = String(b.ate || '') || de;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(de) || !/^\d{4}-\d{2}-\d{2}$/.test(ate) || ate < de) return erro(res, 400, 'Confira as datas.');
      if (L.addDias(de, 31) < ate) return erro(res, 400, 'Manutenção de no máximo 31 dias de uma vez.');
      const diaTodo = b.diaTodo !== false;
      const ini = diaTodo ? c.abre : String(b.inicio || ''); const fim = diaTodo ? c.fecha : String(b.fim || '');
      if (!/^\d{2}:\d{2}$/.test(ini) || !/^\d{2}:\d{2}$/.test(fim) || fim <= ini) return erro(res, 400, 'Confira o horário da manutenção.');
      const courts = alvo === 'q1' ? [1] : alvo === 'q2' ? [2] : [1, 2];
      const sobre = (i, f) => (!i || !f) ? true : (i < fim && ini < f);
      const criadas = []; const afetadas = []; const fixosAfet = [];
      for (let d = de; d <= ate; d = L.addDias(d, 1)) {
        const rs = await reservasEntre(d, d);
        // quem já ocupa (antes de bloquear, para saber em que quadra cada um cai)
        for (const x of await fixosNoPeriodo(c, d, d, rs)) {
          if (x.cancelado || x.cedeAoEvento) continue;
          const qs = String(x.quadrasNum || '1').split(',').map(Number);
          if (sobre(x.inicio, x.fim) && (alvo === 'arena' || qs.some((q) => courts.includes(q)))) fixosAfet.push(x);
        }
        for (const r of rs) {
          if (!['confirmada', 'pendente', 'conflito'].includes(r.status) || (r.tipo === 'bloqueio' && r.manut)) continue;
          if (r.status === 'pendente' && !L.ativa(r, agoraISO())) continue;
          if (r.tipo === 'evento') { if (alvo === 'arena' || r.espaco === 'arena') afetadas.push(r.id); continue; }
          if (r.tipo === 'bloqueio' && r.espaco === 'tudo') continue;
          const qs = String(r.quadras_num || '').split(',').map(Number).filter(Boolean);
          if (sobre(r.inicio, r.fim) && (alvo === 'arena' || !qs.length || qs.some((q) => courts.includes(q)))) afetadas.push(r.id);
        }
        const id = uid();
        const espaco = alvo === 'arena' ? (diaTodo ? 'tudo' : 'arena-parcial') : null;
        await db.run(
          `INSERT INTO reservas (id, tipo, data, inicio, fim, quadras, espaco, resp, telefone, valor, valor_pix, status, origem, expira_em, obs, criado, quadras_num, por, cobranca, manut)
           VALUES ($1,'bloqueio',$2,$3,$4,$5,$6,$7,NULL,0,0,'confirmada','admin',NULL,$8,$9,$10,$11,'sem',$12)`,
          [id, d, ini, fim, courts.length, espaco, 'Manutenção', motivo, agoraISO(), espaco === 'tudo' ? null : courts.join(','), quemE(eu), motivo]);
        await registrar(id, eu, `colocou manutenção: ${motivo}`);
        criadas.push(id);
      }
      const onde = alvo === 'arena' ? 'Arena toda' : alvo === 'q12' ? 'Quadras 1 e 2' : `Quadra ${courts[0]}`;
      const quando = `${de.slice(8)}/${de.slice(5, 7)}${ate !== de ? ` a ${ate.slice(8)}/${ate.slice(5, 7)}` : ''} · ${diaTodo ? 'dia todo' : `${ini} às ${fim}`}`;
      const lista = afetadas.length ? (await Promise.all(afetadas.map((x) => db.get('SELECT * FROM reservas WHERE id = $1', [x])))) : [];
      avisos.enviar(`🔧 *Manutenção: ${onde}*\n${quando}\nMotivo: ${motivo}\n${lista.length || fixosAfet.length ? `⚠️ Tem ${lista.length + fixosAfet.length} horário(s) marcado(s) nesse período: remarcar ou devolver no painel.` : 'Nenhuma reserva atingida.'}\n(por ${quemE(eu)})`).catch(() => {});
      return send(res, 201, { ok: true, criadas, onde, quando, afetadas: lista.map((r) => ({ ...r, pix_qr: undefined })), fixos: fixosAfet });
    }
    if (M === 'POST' && p === '/admin/api/fixo') {
      const b = await lerJSON(req);
      // quadra: 1 ou 2 = libera só aquela quadra do fixo nesse dia (fixo nas duas quadras)
      const chave = `${b.data}|${b.fixoId}${[1, 2].includes(Number(b.quadra)) ? `|q${Number(b.quadra)}` : ''}`;
      const set = new Set(c.fixosCancelados || []);
      if (b.cancelar) set.add(chave); else set.delete(chave);
      await salvarCfg({ ...c, fixosCancelados: [...set].sort() });
      return send(res, 200, { ok: true });
    }
    if (M === 'POST' && p === '/admin/api/fixo-cotar') { const b = await lerJSON(req); const cot = await cotarFixoPainel(c, String(b.mes || ''), b.itens); delete cot.linhas; return send(res, 200, { ...cot, meses: mesesPainel() }); }
    if (M === 'GET' && p === '/admin/api/fixo-meses') return send(res, 200, { meses: mesesPainel(), valorHora: Number(c.valorHoraFixo) || 50 });
    if (M === 'POST' && p === '/admin/api/fixo-mensal') return send(res, 201, await criarFixoAdmin(await lerJSON(req), eu));
    // quem joga num fixo (para o ranking): fixo do painel ("fixo:<id>") ou fixo mensal do site (id do grupo)
    if (M === 'POST' && p === '/admin/api/quem-joga') {
      const b = await lerJSON(req);
      const chave = String(b.chave || '').slice(0, 80);
      if (!/^(fixo:[\w-]+|[\w-]{36})$/.test(chave)) return erro(res, 400, 'Fixo inválido.');
      const nomes = (Array.isArray(b.nomes) ? b.nomes : []).map((n) => String(n || '').trim().slice(0, 40)).filter((n) => n.length > 1).slice(0, 30);
      const qj = { ...(c.quemJoga || {}) }; if (nomes.length) qj[chave] = nomes; else delete qj[chave];
      await salvarCfg({ ...c, quemJoga: qj });
      return send(res, 200, { ok: true, nomes });
    }
    if (M === 'POST' && p === '/admin/api/fixos') {
      // cria ou edita um horário fixo (toda semana)
      const b = await lerJSON(req);
      const dias = (Array.isArray(b.dias) ? b.dias : [b.dias]).map(Number).filter((d) => d >= 0 && d <= 6);
      const hh = /^\d{2}:\d{2}$/;
      if (!String(b.nome || '').trim()) return erro(res, 400, 'Informe o nome do fixo.');
      if (!dias.length) return erro(res, 400, 'Escolha o dia da semana.');
      if (!hh.test(b.inicio || '') || !hh.test(b.fim || '') || b.fim <= b.inicio) return erro(res, 400, 'Confira início e fim.');
      const quadras = Number(b.quadras) === 2 ? 2 : 1;
      const fixo = { id: b.id || `${L.toMin(b.inicio)}-${Date.now().toString(36)}`, nome: String(b.nome).trim().slice(0, 60), dias, inicio: b.inicio, fim: b.fim, quadras };
      if (quadras === 1 && [1, 2].includes(Number(b.quadra))) fixo.quadra = Number(b.quadra);
      if (b.valorHora !== undefined && b.valorHora !== '' && b.valorHora !== null) fixo.valorHora = Number(b.valorHora);
      const fixos = (c.fixos || []).filter((f) => f.id !== fixo.id);
      fixos.push(fixo);
      fixos.sort((a, z) => a.dias[0] - z.dias[0] || a.inicio.localeCompare(z.inicio));
      // aviso se passar de 2 quadras em algum horário
      const aviso = [];
      for (const d of dias) {
        const blocos = fixos.filter((f) => f.dias.includes(d)).map((f) => ({ ini: L.toMin(f.inicio), fim: L.toMin(f.fim), q: f.quadras }));
        if (L.quadrasLivresNoIntervalo({ ...c, totalQuadras: c.totalQuadras }, blocos.map((x) => ({ ...x })), 0, 24 * 60) < 0 ||
          blocos.some((x) => blocos.filter((y) => y.ini < x.fim && x.ini < y.fim).reduce((s, y) => s + y.q, 0) > c.totalQuadras)) aviso.push(d);
      }
      await salvarCfg({ ...c, fixos });
      return send(res, 200, { ok: true, fixo, aviso: aviso.length ? 'Atenção: nesse dia os fixos passam de 2 quadras no mesmo horário.' : null });
    }
    m = /^\/admin\/api\/fixos\/([\w.-]+)$/.exec(p);
    if (M === 'DELETE' && m) {
      await salvarCfg({ ...c, fixos: (c.fixos || []).filter((f) => f.id !== m[1]) });
      return send(res, 200, { ok: true });
    }
    if (M === 'POST' && p === '/admin/api/isentar') {
      const b = await lerJSON(req);
      const ml = /\/parte\/([\w-]{36})\/(\d{1,2})/.exec(String(b.link || ''));
      if (!ml) return erro(res, 400, 'Cole o link do PIX (reservas.arenakanoa.com.br/parte/...).');
      const r = await db.get('SELECT * FROM reservas WHERE id = $1', [ml[1]]);
      const partes = r && lerPartes(r); const x = partes && partes[Number(ml[2])];
      if (!x) return erro(res, 404, 'Não achei esse link.');
      if (x.restante) return erro(res, 400, 'Esse é o PIX do restante de quem reservou: não dá para descontar.');
      if (quitada(x)) return send(res, 200, { ok: true, ja: true, nome: x.nome, status: x.status });
      if (x.pessoas > 1 && !b.confirmaGrupo) return send(res, 409, { erro: `Esse PIX é de ${x.pessoas} pessoas (${x.nome}). Descontar a parte toda?`, codigo: 'grupo', nome: x.nome, valor: x.valor });
      await aplicarParte(r.id, Number(ml[2]), agoraISO(), eu, true);
      const n = await db.get('SELECT * FROM reservas WHERE id = $1', [r.id]);
      return send(res, 200, { ok: true, nome: x.nome, valor: x.valor, reserva: { data: r.data, inicio: r.inicio, fim: r.fim, quadras_num: r.quadras_num, resp: r.resp, status: n.status } });
    }
    if (M === 'GET' && p === '/admin/api/busca') {
      const t = String(q.q || '').trim().toLowerCase().slice(0, 60);
      if (t.length < 2) return send(res, 200, { reservas: [] });
      const dig = t.replace(/\D/g, '');
      const rs = await db.all("SELECT * FROM reservas WHERE status <> 'expirada' ORDER BY data DESC, inicio LIMIT 3000");
      const achou = rs.filter((r) => String(r.resp || '').toLowerCase().includes(t) || String(r.obs || '').toLowerCase().includes(t) || String(r.partes || '').toLowerCase().includes(t)
        || (dig.length >= 4 && String(r.telefone || '').replace(/\D/g, '').includes(dig)) || r.id.startsWith(t)).slice(0, 60);
      return send(res, 200, { reservas: achou });
    }
    if (M === 'GET' && p === '/admin/api/dia') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(q.data || '')) return erro(res, 400, 'Data inválida.');
      const rs = await reservasEntre(q.data, q.data);
      return send(res, 200, { data: q.data, fimDeSemana: L.ehFimDeSemanaOuFeriado(c, q.data), valorHora: L.valorHoraEm(c, q.data), abre: c.abre, fecha: c.fecha, passo: c.passoMin,
        grade: L.gradeDoDia(c, L.ocupacaoDoDia(c, q.data, rs, agoraISO())), sinalPct: c.sinalEventoPct || 20, precoArena: L.precoEvento(c, q.data, 'arena'), precoQuiosque: L.precoEvento(c, q.data, 'quiosque') });
    }
    if (M === 'GET' && p === '/admin/api/config') return send(res, 200, c);
    if (M === 'PUT' && p === '/admin/api/config') {
      const b = await lerJSON(req);
      const permitido = ['valorHora', 'reajustes', 'abre', 'fecha', 'holdMin', 'salarioMinimo', 'precos', 'sinalEventoPct', 'feriados', 'fixos', 'diasAntecedencia', 'diasAntecedenciaQuadra', 'valorHoraFixo', 'fixoDesde', 'duracoes', 'promocoes'];
      const novo = { ...c };
      for (const k of permitido) if (k in b) novo[k] = b[k];
      await salvarCfg(novo);
      return send(res, 200, novo);
    }
    return erro(res, 404, 'Rota não encontrada.');
  }

  return send(res, 404, 'Não encontrado');
}

async function main() {
  db = await open();
  // primeira subida: importa os eventos já combinados (seed.json)
  const cont = await db.get('SELECT COUNT(*) AS n FROM reservas');
  if (Number(cont.n) === 0 && fs.existsSync(path.join(__dirname, 'seed.json'))) {
    const seed = JSON.parse(fs.readFileSync(path.join(__dirname, 'seed.json'), 'utf8'));
    for (const s of seed) await criarReservaAdmin(s);
    console.log(`[seed] ${seed.length} reservas importadas`);
  }
  // primeiro usuário vem das variáveis ADMIN_USER / ADMIN_PASSWORD (só se ainda não houver nenhum)
  const nUsu = await db.get('SELECT COUNT(*) AS n FROM usuarios');
  if (Number(nUsu.n) === 0 && process.env.ADMIN_USER && process.env.ADMIN_PASSWORD) {
    await criarUsuario(process.env.ADMIN_USER, process.env.ADMIN_USER, process.env.ADMIN_PASSWORD);
    console.log(`[usuarios] primeiro usuário criado: ${normLogin(process.env.ADMIN_USER)}`);
  }
  // uma vez só: reservas antigas feitas pelo painel (quando só o Guilherme tinha acesso) ficam no nome do primeiro usuário
  const mig = await db.get('SELECT valor FROM config WHERE chave = $1', ['migr_por']);
  if (!mig) {
    const pri = await db.get('SELECT nome, login FROM usuarios ORDER BY criado LIMIT 1');
    if (pri) {
      const r = await db.run("UPDATE reservas SET por = $1 WHERE origem = 'admin' AND (por IS NULL OR por = '')", [pri.nome || pri.login]);
      await db.run('INSERT INTO config (chave, valor) VALUES ($1, $2)', ['migr_por', '1']);
      console.log(`[migr] ${r.changes || 0} reservas do painel marcadas como de ${pri.nome || pri.login}`);
    }
  }
  avisos.setDestinos(await lerAvisos());
  console.log(`[db] ${db.kind} | pagamento: ${mp.modo()} | avisos WhatsApp: ${avisos.destinos().length}`);
  http.createServer(async (req, res) => {
    try { await rotear(req, res); } catch (e) {
      const status = e.status || 500;
      if (status >= 500) console.error(e);
      if (!res.headersSent) { if (e.codigo) send(res, status, { erro: e.message, codigo: e.codigo }); else erro(res, status, e.status ? e.message : 'Erro interno. Tente novamente.'); }
    }
  }).listen(PORT, () => console.log(`Arena Kanoa reservas na porta ${PORT}`));
  const rodarRenov = () => exclusivo(verificarRenovacoes).catch((e) => console.error('[renovação]', e.message)).then(() => exclusivo(verificarSaldos)).catch((e) => console.error('[saldo]', e.message)).then(() => verificarCobrancas()).catch((e) => console.error('[cobrança]', e.message)).then(() => verificarEstornos()).catch((e) => console.error('[saldo]', e.message));
  setTimeout(rodarRenov, 20e3); setInterval(rodarRenov, 10 * 60e3);
}

if (require.main === module) main();
module.exports = { main };
