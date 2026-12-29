// Regras da Arena: preços, horários, fixos e disponibilidade.

const DEFAULTS = {
  valorHora: 50,            // por quadra (preço avulso)
  reajustes: [{ desde: '2027-01-01', valorHora: 55 }], // a partir dessa data, hora avulsa passa a este valor
  totalQuadras: 2,
  abre: '07:00',
  fecha: '23:00',
  passoMin: 30,
  duracoes: [60, 90, 120, 150, 180, 210, 240, 270, 300], // até 5h, de 30 em 30 min
  diasAntecedencia: 365,       // eventos: até 1 ano
  diasAntecedenciaQuadra: 30,  // quadra avulsa: só os próximos 30 dias
  valorHoraFixo: 50,           // fixo mensal: por hora, por quadra
  fixoDesde: process.env.FIXO_DESDE || '2027-01-01', // o fixo mensal pelo site só abre a partir desta data
  holdMin: 30,              // minutos que o horário fica segurado aguardando o PIX (Mercado Pago)
  holdManualMin: 180,       // no PIX manual a Arena confirma olhando o extrato, então segura mais tempo
  salarioMinimo: 1621,
  precos: {
    arena: { semana: 1000, fimDeSemana: 'salarioMinimo' },
    quiosque: { semana: 400, fimDeSemana: 700 },
  },
  // 2º dia emendado na Arena Completa: o dia mais caro fica cheio e o outro sai por esse valor
  segundoDia: { semana: 500, fimDeSemana: 700 },
  sinalEventoPct: 20,       // % do valor do evento cobrado no PIX para garantir a data (quadra paga 100%)
  feriados: [
    '2026-11-02', '2026-11-15', '2026-11-20', '2026-12-25',
    '2027-01-01', '2027-03-26', '2027-04-21', '2027-05-01', '2027-05-27',
    '2027-09-07', '2027-10-12', '2027-11-02', '2027-11-15', '2027-11-20', '2027-12-25',
  ],
  fixos: [
    { id: 'misto-seg', nome: 'Misto', dias: [1], inicio: '17:30', fim: '19:30', quadras: 2 },
    { id: 'thaila-ter', nome: 'Thaila', dias: [2], inicio: '17:30', fim: '19:30', quadras: 1 },
    { id: 'patricia-qua', nome: 'Patrícia Peterlini', dias: [3], inicio: '15:00', fim: '17:00', quadras: 1 },
    { id: 'thaila-qua', nome: 'Thaila', dias: [3], inicio: '17:00', fim: '19:00', quadras: 1 },
    { id: 'lidiane-qua', nome: 'Lidiane Pieroni', dias: [3], inicio: '17:30', fim: '19:30', quadras: 1 },
    { id: 'misto-qui', nome: 'Misto', dias: [4], inicio: '17:30', fim: '19:30', quadras: 2 },
  ],
  fixosCancelados: [],
  // promoções de evento: preço do pacote (todas as datas juntas); aparecem no calendário com a etiqueta PROMOÇÃO
  promocoes: [
    { id: 'natal-2026', titulo: 'Pacote Natal', espaco: 'arena', datas: ['2026-12-24', '2026-12-25'], valor: 1500, valorDe: 2000,
      descricao: 'Arena Completa nos dias 24 e 25 de dezembro: os 2 dias de R$ 2.000 por R$ 1.500.' },
  ],      // "YYYY-MM-DD|idDoFixo"
};

const toMin = (hhmm) => { const [h, m] = String(hhmm).split(':').map(Number); return h * 60 + (m || 0); };
const toHHMM = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
const round2 = (v) => Math.round(v * 100) / 100;

// "agora" no fuso de Sete Quedas (America/Campo_Grande, UTC-4)
function agoraLocal() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Campo_Grande', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date());
  const g = (t) => parts.find((p) => p.type === t).value;
  const hora = g('hour') === '24' ? '00' : g('hour');
  return { data: `${g('year')}-${g('month')}-${g('day')}`, min: toMin(`${hora}:${g('minute')}`) };
}

function addDias(data, n) {
  const d = new Date(`${data}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const diaSemana = (data) => new Date(`${data}T12:00:00Z`).getUTCDay();

function ehFimDeSemanaOuFeriado(cfg, data) {
  const w = diaSemana(data);
  return w === 0 || w === 6 || (cfg.feriados || []).includes(data);
}

function precoEvento(cfg, data, espaco) {
  const tab = cfg.precos[espaco];
  if (!tab) return null;
  let v = ehFimDeSemanaOuFeriado(cfg, data) ? tab.fimDeSemana : tab.semana;
  if (v === 'salarioMinimo') v = cfg.salarioMinimo;
  return Number(v);
}

// preço do 2º dia (B) para quem já reservou o dia A: o mais caro fica cheio, o outro com desconto
function precoSegundoDia(cfg, a, b) {
  const sd = cfg.segundoDia || { semana: 500, fimDeSemana: 700 };
  const desc = (d) => Number(ehFimDeSemanaOuFeriado(cfg, d) ? sd.fimDeSemana : sd.semana);
  const fa = precoEvento(cfg, a, 'arena'), fb = precoEvento(cfg, b, 'arena');
  if (fa >= fb) return { valor: round2(desc(b)), troca: false, cheioA: fa, cheioB: fb };
  return { valor: round2(fb + desc(a) - fa), troca: true, cheioA: fa, cheioB: fb, descA: desc(a) };
}

// pacote de 2 dias colados (Arena Completa): o dia mais caro cheio, o outro com o desconto do 2º dia
function precoDupla(cfg, a, b) {
  const sd = cfg.segundoDia || { semana: 500, fimDeSemana: 700 };
  const desc = (d) => Number(ehFimDeSemanaOuFeriado(cfg, d) ? sd.fimDeSemana : sd.semana);
  const fa = precoEvento(cfg, a, 'arena'), fb = precoEvento(cfg, b, 'arena');
  const valores = fa >= fb ? { [a]: fa, [b]: desc(b) } : { [a]: desc(a), [b]: fb };
  return { valores, valor: round2(valores[a] + valores[b]), cheio: round2(fa + fb) };
}

// valor da hora avulsa na data da reserva (considera reajustes programados)
function valorHoraEm(cfg, data) {
  let v = Number(cfg.valorHora) || 50;
  for (const r of [...(cfg.reajustes || [])].sort((a, b) => a.desde.localeCompare(b.desde))) {
    if (data && data >= r.desde) v = Number(r.valorHora) || v;
  }
  return v;
}

function precoQuadra(cfg, quadras, durMin, data) {
  return round2(quadras * (durMin / 60) * valorHoraEm(cfg, data));
}

const ativa = (r, agoraISO) =>
  r.status === 'confirmada' || r.status === 'conflito' ||
  (r.status === 'pendente' && r.expira_em && r.expira_em > agoraISO);

const parseQuadras = (v, q, total) => {
  const arr = String(v || '').split(',').map(Number).filter((n) => n >= 1 && n <= total);
  return arr.length ? [...new Set(arr)].sort() : null;
};
const sobrepoe = (a, b) => a.ini < b.fim && b.ini < a.fim;

// Distribui os blocos nas quadras: quem já tem quadra definida fica nela; o resto vai
// preferencialmente para a Quadra 1, e só usa a Quadra 2 se a 1 estiver ocupada.
function alocar(cfg, blocos) {
  const total = cfg.totalQuadras;
  const ocup = {};
  for (let c = 1; c <= total; c++) ocup[c] = [];
  const fixos = blocos.filter((b) => b.courts);
  const auto = blocos.filter((b) => !b.courts).sort((x, y) => x.ini - y.ini || y.q - x.q);
  for (const b of fixos) for (const c of b.courts) ocup[c].push(b);
  for (const b of auto) {
    if (b.q >= total) b.courts = Array.from({ length: total }, (_, i) => i + 1);
    else {
      const livre = Object.keys(ocup).map(Number).find((c) => !ocup[c].some((o) => sobrepoe(o, b)));
      b.courts = [livre || 1];
      if (!livre) b.conflito = true;
    }
    for (const c of b.courts) ocup[c].push(b);
  }
  return ocup;
}

function quadrasLivresLista(ocup, ini, fim) {
  return Object.keys(ocup).map(Number).filter((c) => !ocup[c].some((o) => o.ini < fim && ini < o.fim));
}

// Tudo o que ocupa o dia: reservas ativas + fixos (que somem se houver evento da arena inteira)
function ocupacaoDoDia(cfg, data, reservas, agoraISO) {
  const doDia = reservas.filter((r) => r.data === data && ativa(r, agoraISO));
  const eventos = doDia.filter((r) => r.tipo === 'evento');
  const bloqueioTotal = doDia.some((r) => r.tipo === 'bloqueio' && r.espaco === 'tudo');
  // manutenção: bloqueio com motivo (r.manut). Arena toda no dia todo = espaco 'tudo'; arena toda por algumas horas = 'arena-parcial'
  const manutTotal = doDia.some((r) => r.tipo === 'bloqueio' && r.espaco === 'tudo' && r.manut);
  const manutArena = doDia.some((r) => r.tipo === 'bloqueio' && r.manut && (r.espaco === 'tudo' || r.espaco === 'arena-parcial'));
  const eventoArena = eventos.some((r) => r.espaco === 'arena');
  const quadrasBloqueadas = bloqueioTotal || eventoArena;

  const blocos = [];
  for (const r of doDia) {
    if (r.tipo === 'quadra' || (r.tipo === 'bloqueio' && r.espaco !== 'tudo')) {
      const q = Math.min(Number(r.quadras) || cfg.totalQuadras, cfg.totalQuadras);
      blocos.push({ ini: toMin(r.inicio || cfg.abre), fim: toMin(r.fim || cfg.fecha), q, courts: parseQuadras(r.quadras_num, q, cfg.totalQuadras), origem: r.id, nome: r.resp, esporte: r.tipo === 'quadra' ? (r.esporte || 'beach') : null, manut: r.tipo === 'bloqueio' && !!r.manut });
    }
  }
  const fixosDoDia = [];
  if (!quadrasBloqueadas) {
    // fixos mensais contratados pelo site: ocupam a quadra, mas cedem ao evento da Arena Completa
    for (const r of doDia) {
      if (r.tipo !== 'fixo') continue;
      const q = Math.min(Number(r.quadras) || 1, cfg.totalQuadras);
      blocos.push({ ini: toMin(r.inicio), fim: toMin(r.fim), q, courts: parseQuadras(r.quadras_num, q, cfg.totalQuadras), origem: r.id, nome: r.resp, esporte: r.esporte || 'beach' });
    }
    const w = diaSemana(data);
    for (const f of cfg.fixos || []) {
      if (!f.dias.includes(w)) continue;
      const canc = cfg.fixosCancelados || [];
      if (canc.includes(`${data}|${f.id}`)) continue;
      let q = Math.min(Number(f.quadras) || 1, cfg.totalQuadras);
      let courts = q >= cfg.totalQuadras ? null : parseQuadras(f.quadra, q, cfg.totalQuadras);
      // fixo nas duas quadras com uma delas liberada só neste dia
      if (q >= 2) {
        const sobra = [1, 2].filter((n) => !canc.includes(`${data}|${f.id}|q${n}`));
        if (!sobra.length) continue;
        if (sobra.length === 1) { q = 1; courts = sobra; }
      }
      blocos.push({ ini: toMin(f.inicio), fim: toMin(f.fim), q, courts, origem: `fixo:${f.id}`, nome: f.nome, esporte: f.esporte || 'beach' });
      fixosDoDia.push(f);
    }
  }
  const ocup = alocar(cfg, blocos);
  return { doDia, eventos, bloqueioTotal, eventoArena, quadrasBloqueadas, blocos, fixosDoDia, ocup, manutTotal, manutArena };
}

// quantas quadras ficam livres o intervalo inteiro (cada uma tem que estar livre do início ao fim)
function quadrasLivresNoIntervalo(cfg, blocos, ini, fim) {
  const ocup = alocar(cfg, blocos.map((b) => ({ ...b, courts: b.courts ? [...b.courts] : null })));
  return quadrasLivresLista(ocup, ini, fim).length;
}

// escolhe a(s) quadra(s) para uma reserva nova: Quadra 1 sempre que der
function escolherQuadras(cfg, oc, ini, fim, q) {
  const livres = quadrasLivresLista(oc.ocup, ini, fim);
  if (livres.length < q) return null;
  return livres.slice(0, q);
}

// grade do dia (de 30 em 30 min) com o que está ocupado em cada quadra, sem nomes
function gradeDoDia(cfg, oc) {
  const out = [];
  for (let t = toMin(cfg.abre); t < toMin(cfg.fecha); t += cfg.passoMin) {
    const linha = { hora: toHHMM(t) };
    for (let c = 1; c <= cfg.totalQuadras; c++) {
      linha[`q${c}`] = oc.quadrasBloqueadas || oc.ocup[c].some((o) => o.ini <= t && t < o.fim);
      const b = oc.ocup[c].find((o) => o.ini <= t && t < o.fim);
      if (b && b.esporte) linha[`e${c}`] = b.esporte;
      // horário em manutenção: o site mostra "Manutenção" em vez do X
      if (oc.manutTotal || oc.ocup[c].some((o) => o.manut && o.ini <= t && t < o.fim)) linha[`m${c}`] = 1;
    }
    out.push(linha);
  }
  return out;
}

function validaData(cfg, data) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data || '')) return 'Data inválida.';
  const hoje = agoraLocal().data;
  if (data < hoje) return 'Essa data já passou.';
  if (data > addDias(hoje, cfg.diasAntecedencia)) return `Reservas abertas só para os próximos ${cfg.diasAntecedencia} dias.`;
  return null;
}

// Horários de início disponíveis para uma reserva de quadra
function horariosQuadra(cfg, data, durMin, quadras, reservas, agoraISO) {
  const oc = ocupacaoDoDia(cfg, data, reservas, agoraISO);
  if (oc.quadrasBloqueadas) return [];
  const agora = agoraLocal();
  const abre = toMin(cfg.abre), fecha = toMin(cfg.fecha);
  const out = [];
  for (let t = abre; t + durMin <= fecha; t += cfg.passoMin) {
    // tolerância: um horário que começou há até 30 min ainda dá para reservar (a galera chega e quer jogar já, ou quer +1h depois do jogo)
    if (data === agora.data && t < agora.min - (cfg.toleranciaMin ?? 30)) continue;
    if (quadrasLivresLista(oc.ocup, t, t + durMin).length >= quadras) out.push(toHHMM(t));
  }
  return out;
}

function eventoDisponivel(cfg, data, espaco, reservas, agoraISO) {
  const oc = ocupacaoDoDia(cfg, data, reservas, agoraISO);
  if (oc.bloqueioTotal || oc.manutArena) return false;
  if (oc.eventos.length) return false; // um evento por dia
  // evento tem preferência sobre as quadras (avulsas e fixos): quem tinha quadra é avisado para devolver ou remarcar
  return true;
}

// fração (0 a 1) das horas de quadra já ocupadas no dia (as 2 quadras, do abre ao fecha)
function ocupacaoQuadras(cfg, data, reservas, agoraISO) {
  const oc = ocupacaoDoDia(cfg, data, reservas, agoraISO);
  if (oc.quadrasBloqueadas) return 1;
  const g = gradeDoDia(cfg, oc);
  let tot = 0, ocup = 0;
  for (const l of g) for (let c = 1; c <= cfg.totalQuadras; c++) { tot++; if (l[`q${c}`]) ocup++; }
  return tot ? Math.round((ocup / tot) * 100) / 100 : 0;
}

// Resumo de um mês para o calendário público: por dia, se há horário de quadra e se evento está livre
// filtro opcional { inicio, fim, quadras }: marca os dias em que esse horário está livre
function resumoMes(cfg, ano, mes, reservas, agoraISO, filtro) {
  const dias = [];
  const hoje = agoraLocal().data;
  const limite = addDias(hoje, cfg.diasAntecedencia);
  const n = new Date(Date.UTC(ano, mes, 0)).getUTCDate();
  for (let d = 1; d <= n; d++) {
    const data = `${ano}-${String(mes).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    if (data < hoje || data > limite) { dias.push({ data, aberto: false }); continue; }
    const quadraFora = data > addDias(hoje, cfg.diasAntecedenciaQuadra || 30);
    dias.push({
      data,
      aberto: true,
      quadraFora,
      quadra: !quadraFora && horariosQuadra(cfg, data, 60, 1, reservas, agoraISO).length > 0,
      ocup: ocupacaoQuadras(cfg, data, reservas, agoraISO),
      filtroOk: filtro ? (!quadraFora && (() => {
        const ini = toMin(filtro.inicio), fim = toMin(filtro.fim);
        if (data === hoje && ini < agoraLocal().min - (cfg.toleranciaMin ?? 30)) return false;
        const oc = ocupacaoDoDia(cfg, data, reservas, agoraISO);
        return !oc.quadrasBloqueadas && quadrasLivresLista(oc.ocup, ini, fim).length >= filtro.quadras;
      })()) : undefined,
      arena: eventoDisponivel(cfg, data, 'arena', reservas, agoraISO),
      quiosque: eventoDisponivel(cfg, data, 'quiosque', reservas, agoraISO),
      fimDeSemana: ehFimDeSemanaOuFeriado(cfg, data),
      manutA: ocupacaoDoDia(cfg, data, reservas, agoraISO).manutArena || undefined,
      manut: (() => { const oc = ocupacaoDoDia(cfg, data, reservas, agoraISO); if (oc.manutTotal) return true; const g = gradeDoDia(cfg, oc); return g.length > 0 && g.every((l) => Object.keys(l).filter((k) => /^m\d$/.test(k)).length >= cfg.totalQuadras); })() || undefined,
      promo: (() => { const p = promoDoDia(cfg, data); return p ? { id: p.id, titulo: p.titulo, espaco: p.espaco } : undefined; })(),
    });
  }
  return dias;
}

// ---------- fixo mensal pelo site ----------
const DIAS_SEMANA = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];
function mesesFixo(cfg) {
  const hoje = agoraLocal().data;
  if (hoje < (cfg.fixoDesde || '2027-01-01')) return [];
  const [y, m] = hoje.split('-').map(Number);
  const prox = m === 12 ? [y + 1, 1] : [y, m + 1];
  return [[y, m], prox].map(([a, b]) => `${a}-${String(b).padStart(2, '0')}`);
}
// itens: [{ dia: 0-6, inicio: 'HH:MM', fim: 'HH:MM', quadras: 1|2 }]
// opts (painel): { qualquerDia: true } libera sábado e domingo; it.quadra (1|2) prende o fixo numa quadra
function cotarFixo(cfg, mes, itens, reservas, agoraISO, opts = {}) {
  if (!/^\d{4}-\d{2}$/.test(mes || '')) throw new Error('Mês inválido.');
  if (!Array.isArray(itens) || !itens.length) throw new Error('Escolha pelo menos um dia da semana.');
  if (itens.length > 7) throw new Error('No máximo 7 horários por fixo.');
  const hoje = agoraLocal().data;
  const [y, m] = mes.split('-').map(Number);
  const nDias = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const vh = Number(cfg.valorHoraFixo) || 50;
  const extra = [];
  let total = 0;
  const out = itens.map((it, k) => {
    const dia = Number(it.dia), quadras = Number(it.quadras) === 2 ? 2 : 1;
    const ini = toMin(it.inicio), fim = toMin(it.fim);
    if (!(dia >= 0 && dia <= 6)) throw new Error('Dia da semana inválido.');
    if ((dia === 0 || dia === 6) && !opts.qualquerDia) throw new Error('O fixo mensal é só de segunda a sexta. Sábado e domingo, reserve avulso.');
    const presa = quadras === 1 && [1, 2].includes(Number(it.quadra)) ? Number(it.quadra) : null;
    if (!/^\d{2}:\d{2}$/.test(it.inicio || '') || !/^\d{2}:\d{2}$/.test(it.fim || '')) throw new Error('Horário inválido.');
    if (ini < toMin(cfg.abre) || fim > toMin(cfg.fecha) || fim - ini < 60 || fim - ini > 300 || ini % cfg.passoMin || fim % cfg.passoMin) throw new Error('Horário inválido: de 1h até 5h, entre ' + cfg.abre + ' e ' + cfg.fecha + '.');
    const horas = (fim - ini) / 60;
    const datas = [];
    for (let d = 1; d <= nDias; d++) {
      const data = `${mes}-${String(d).padStart(2, '0')}`;
      if (diaSemana(data) !== dia || data <= hoje) continue;
      const oc = ocupacaoDoDia(cfg, data, [...reservas, ...extra], agoraISO);
      let motivo = null, qs = null;
      if (oc.quadrasBloqueadas) motivo = 'evento';
      else if (presa) { qs = quadrasLivresLista(oc.ocup, ini, fim).includes(presa) ? [presa] : null; if (!qs) motivo = 'ocupado'; }
      else { qs = escolherQuadras(cfg, oc, ini, fim, quadras); if (!qs) motivo = 'ocupado'; }
      if (qs) extra.push({ id: `cot-${k}-${data}`, tipo: 'fixo', data, inicio: it.inicio, fim: it.fim, quadras, quadras_num: qs.join(','), status: 'confirmada' });
      datas.push({ data, ok: !!qs, motivo, quadrasNum: qs ? qs.join(',') : null });
    }
    const okN = datas.filter((x) => x.ok).length;
    const valor = round2(okN * horas * quadras * vh);
    total += valor;
    return { dia, nomeDia: DIAS_SEMANA[dia], inicio: it.inicio, fim: it.fim, quadras, quadra: presa, horas, datas, valor };
  });
  return { mes, valorHora: vh, itens: out, total: round2(total), linhas: extra };
}

// promoção ativa que cobre essa data (e esse espaço, se informado)
function promoDoDia(cfg, data, espaco) {
  const hoje = agoraLocal().data;
  return (cfg.promocoes || []).find((p) => Array.isArray(p.datas) && p.datas.includes(data) && (!espaco || p.espaco === espaco) && p.datas.every((d) => d >= hoje)) || null;
}

// Regra dos esportes (olhando a outra quadra no mesmo horário):
// beach tennis primeiro -> só beach tennis; vôlei/futevôlei primeiro -> libera os 3, mas avisa quem vai jogar beach.
const ESPORTES = { beach: 'beach tennis', volei: 'vôlei', futevolei: 'futevôlei' };
function regraEsporte(oc, ini, fim, esporte, quadrasUsadas) {
  const outros = [];
  for (const c of Object.keys(oc.ocup).map(Number)) {
    if ((quadrasUsadas || []).includes(c)) continue;
    for (const o of oc.ocup[c]) if (o.ini < fim && ini < o.fim && o.esporte) outros.push(o.esporte);
  }
  if (esporte !== 'beach' && outros.includes('beach')) return { bloqueio: true, msg: 'Quadra alugada para beach tennis nesse horário: é permitido somente o aluguel para beach tennis.' };
  const dif = [...new Set(outros.filter((e) => e !== esporte && e !== 'beach'))];
  if (esporte === 'beach' && dif.length) return { aviso: true, msg: `A outra quadra está alugada para ${dif.map((e) => ESPORTES[e] || e).join(' e ')} nesse horário. Você quer alugar mesmo assim?` };
  return {};
}

// divide o total por pessoa sem perder centavo: quem sobra (os centavos) vai para as primeiras pessoas da lista
// grupos = [pessoas do PIX 1, pessoas do PIX 2, ...] (donos por último, para o centavo cair em quem paga)
function rateio(total, grupos) {
  const N = grupos.reduce((t, g) => t + g, 0); if (!N) return grupos.map(() => 0);
  const T = Math.round(total * 100); const base = Math.floor(T / N); let resto = T - base * N;
  return grupos.map((g) => { const extra = Math.min(resto, g); resto -= extra; return (base * g + extra) / 100; });
}
module.exports = {
  rateio, DEFAULTS, toMin, toHHMM, round2, agoraLocal, addDias, diaSemana, ehFimDeSemanaOuFeriado,
  precoEvento, precoSegundoDia, precoDupla, precoQuadra, valorHoraEm, ativa, ocupacaoDoDia, quadrasLivresNoIntervalo, quadrasLivresLista, escolherQuadras, gradeDoDia, alocar, validaData,
  horariosQuadra, eventoDisponivel, resumoMes, mesesFixo, cotarFixo, DIAS_SEMANA, promoDoDia, ocupacaoQuadras, regraEsporte, ESPORTES,
};
