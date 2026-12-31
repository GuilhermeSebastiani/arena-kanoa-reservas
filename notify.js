// Avisos no WhatsApp (CallMeBot). Configure em NOTIFY_WHATSAPP: "5567999711303:CHAVE,5567996535463:CHAVE2"
const DIAS = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];
let extras = [];
function normFone(f) { let n = String(f || '').replace(/\D/g, ''); if (n.length === 10 || n.length === 11) n = '55' + n; return n; }
function setDestinos(lista) { extras = (Array.isArray(lista) ? lista : []).map((d) => ({ fone: normFone(d.fone), chave: String(d.chave || '').trim() })); }
function destinos() {
  const env = String(process.env.NOTIFY_WHATSAPP || '').split(',').map((s) => s.trim()).filter(Boolean)
    .map((s) => { const [fone, chave] = s.split(':'); return { fone: normFone(fone), chave: (chave || '').trim() }; });
  return [...env, ...extras].filter((d) => d.fone.length >= 12 && d.chave);
}
function brl(v) { return Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }); }
function dataBR(iso) {
  const [y, m, d] = String(iso).split('-').map(Number);
  const dia = DIAS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${dia} ${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}`;
}
function linkCliente(tel) {
  let n = String(tel || '').replace(/\D/g, '');
  if (n.length === 10 || n.length === 11) n = '55' + n;
  return n ? `https://wa.me/${n}` : '';
}
// link direto para a reserva no painel (abre o Calendário no dia, com ela destacada)
const HOST_PAINEL = (process.env.BASE_URL || 'https://reservas.arenakanoa.com.br').replace(/\/$/, '').replace(/^https?:\/\//, '');
const linkPainel = (r) => (r && r.id && r.data ? `${HOST_PAINEL}${(process.env.ADMIN_PATH || '/kanoa-adm-9x4q7').replace(/\/$/, '')}?dia=${r.data}&r=${r.id}` : '');
function texto(r, motivo) {
  const quadra = r.tipo === 'quadra';
  const nn = r.numero ? ` nº ${r.numero}` : '';
  const cab = motivo === 'conflito' ? `⚠️ *PIX pago fora do prazo e o horário já estava ocupado!*${nn ? ` (reserva${nn})` : ''} Devolver ou remarcar.`
    : motivo === 'aguardando' ? (quadra ? `🎾 *Nova reserva de quadra${nn}* (aguardando PIX)` : `🎉 *Nova reserva de evento${nn}* (aguardando PIX)`)
    : (quadra ? `🎾 *Nova reserva de quadra${nn}!*` : `🎉 *Nova reserva de evento${nn}!*`);
  const linhas = [cab];
  if (quadra) {
    const qs = r.quadras_num ? `Quadra ${String(r.quadras_num).replace(',', ' e ')}` : `${r.quadras} quadra(s)`;
    const esp = { beach: '🎾 Beach tennis', volei: '🏐 Vôlei', futevolei: '⚽ Futevôlei' }[r.esporte || 'beach'];
    linhas.push(`${qs} · ${dataBR(r.data)} · ${r.inicio} às ${r.fim}`);
    linhas.push(esp);
  } else {
    linhas.push(`${r.espaco === 'arena' ? 'Arena Completa' : 'Quiosque'} · ${r.datasTxt ? r.datasTxt : dataBR(r.data)}`);
  }
  linhas.push(`${r.resp} · ${r.telefone}`);
  const pago = motivo === 'aguardando' ? 'PIX pendente' : 'PIX pago ✅';
  if (!quadra && r.valor_pix && r.valor_pix < r.valor) linhas.push(`Total ${brl(r.valor)} · sinal ${brl(r.valor_pix)} · ${pago}`);
  else linhas.push(`${brl(r.valor)} · ${pago}`);
  if (r.obs) linhas.push(`📝 ${String(r.obs).slice(0, 300)}`);
  const wa = linkCliente(r.telefone);
  if (wa) linhas.push(`👉 Chamar no WhatsApp: ${wa}`);
  if (motivo === 'conflito' && linkPainel(r)) linhas.push(`🛠️ Abrir no painel: ${linkPainel(r)}`);
  return linhas.join('\n');
}
// avisos do que foi feito no painel (bloqueio, reserva nova, marcar pago), com quem fez
function textoPainel(r, motivo, quem) {
  const por = quem ? ` (por ${quem})` : '';
  if (r.tipo === 'bloqueio') {
    const onde = r.espaco === 'tudo' ? 'Arena Completa' : (r.quadras_num ? `Quadra ${String(r.quadras_num).replace(',', ' e ')}` : 'Quadras');
    const l = [`${r.cobranca === 'pre' ? '⏳ *Pré-reserva feita pelo painel*' : '🔒 *Bloqueio feito pelo painel*'}${por}`, `${onde} · ${dataBR(r.data)}${r.inicio ? ` · ${r.inicio} às ${r.fim}` : ''}`];
    if (r.resp) l.push(`${r.resp}${r.telefone ? ' · ' + r.telefone : ''}`);
    if (r.obs) l.push(`📝 ${String(r.obs).slice(0, 200)}`);
    if (linkPainel(r)) l.push(`🛠️ Abrir no painel: ${linkPainel(r)}`);
    return l.join('\n');
  }
  const base = texto(r, motivo === 'pago' || motivo === 'marcou' ? 'pago' : 'aguardando').split('\n');
  const nn = r.numero ? ` nº ${r.numero}` : '';
  if (r.editado) {
    // reserva que já existia e foi mudada (não é reserva nova)
    const quando = r.editado.criado ? ` (feita em ${new Date(r.editado.criado).toLocaleDateString('pt-BR', { timeZone: 'America/Campo_Grande', day: '2-digit', month: '2-digit' })})` : '';
    const oque = r.editado.de === 'pix_unico' ? 'agora com PIX da galera' : r.editado.de === 'pre' ? 'pré-reserva confirmada' : 'bloqueio virou reserva com PIX';
    base[0] = `✏️ *Edição da reserva${nn}*${quando} · ${oque}${por}`;
  } else base[0] = motivo === 'marcou' ? `✅ *Reserva${nn} marcada como paga pelo painel*${por}` : `${base[0].replace(/\*$/, '').replace(/\*([^*]*)\*/, '*$1*')} · pelo painel${por}`;
  if (motivo !== 'pago' && motivo !== 'marcou' && r.cobranca === 'receber') base.push('💳 PIX sai sozinho 24h antes');
  if (linkPainel(r)) base.push(`🛠️ Abrir no painel: ${linkPainel(r)}`);
  if (r.partes) { let n = 0; try { n = (typeof r.partes === 'string' ? JSON.parse(r.partes) : r.partes).filter((x) => x.status !== 'isento').length; } catch {} if (n > 1) base.push(`💸 PIX dividido em ${n}`); }
  return base.join('\n');
}
async function enviar(msg) {
  const ds = destinos();
  if (!ds.length) return { enviados: 0, motivo: 'NOTIFY_WHATSAPP não configurado' };
  let ok = 0; const erros = [];
  for (const d of ds) {
    const url = `https://api.callmebot.com/whatsapp.php?phone=%2B${d.fone}&text=${encodeURIComponent(msg)}&apikey=${encodeURIComponent(d.chave)}`;
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(15000) });
      const body = await resp.text();
      if (resp.ok && !/error|invalid/i.test(body.slice(0, 300))) ok++; else erros.push(`${d.fone.slice(-4)}: ${resp.status}`);
    } catch (e) { erros.push(`${d.fone.slice(-4)}: ${e.message}`); }
    await new Promise((r) => setTimeout(r, 1200));
  }
  if (erros.length) console.error('[aviso whatsapp]', erros.join(' | '));
  return { enviados: ok, erros };
}
// não trava a reserva: dispara e segue
function avisarReserva(r, motivo) { enviar(texto(r, motivo)).catch((e) => console.error('[aviso whatsapp]', e.message)); }

function qNome(n) { return n ? `Quadra ${String(n).replace(',', ' e ')}` : ''; }
function textoFixo(m, rows, motivo) {
  const cab = motivo === 'conflito' ? '⚠️ *Fixo mensal pago fora do prazo e algum horário já estava ocupado!* Conferir.'
    : motivo === 'aguardando' ? '📅 *Novo fixo mensal* (aguardando PIX)' : /^Renovação/.test(m.obs || '') ? '🔁 *Fixo renovado! PIX pago ✅*' : '📅 *Novo fixo mensal!*';
  const linhas = [cab, `${m.resp} · ${m.telefone}`];
  const porItem = {};
  for (const r of rows) {
    const k = `${DIAS[new Date(r.data + 'T12:00:00Z').getUTCDay()]} ${r.inicio} às ${r.fim} · ${r.quadras} quadra${r.quadras > 1 ? 's' : ''}`;
    (porItem[k] = porItem[k] || []).push(r.data.slice(8) + '/' + r.data.slice(5, 7));
  }
  for (const [k, ds] of Object.entries(porItem)) linhas.push(`• ${k}: ${ds.join(', ')}`);
  linhas.push(`${brl(m.valor_pix)} no mês · ${motivo === 'aguardando' ? 'PIX pendente' : 'PIX pago ✅'}`);
  const wa = linkCliente(m.telefone); if (wa) linhas.push(`👉 Chamar no WhatsApp: ${wa}`);
  return linhas.join('\n');
}
function avisarFixo(m, rows, motivo) { enviar(textoFixo(m, rows, motivo)).catch((e) => console.error('[aviso whatsapp]', e.message)); }
function textoAfetados(ev, rows, painel) {
  const linhas = [rows.length ? `⚠️ *Evento marcado em dia com quadra reservada!*` : `📅 *Evento marcado em dia de fixo*`, `Arena Completa · ${dataBR(ev.data)} · ${ev.resp || ''}`];
  if (rows.length) linhas.push('', 'Essas quadras precisam ser *devolvidas ou remarcadas* (na Agenda: Remarcar ou Cancelar e devolver):');
  for (const r of rows) linhas.push(`• ${r.resp} (${r.tipo === 'fixo' ? 'fixo' : 'avulsa'}${r.status === 'pendente' ? ', ainda não pago' : ''}) · ${r.inicio} às ${r.fim} · ${qNome(r.quadras_num) || r.quadras + ' quadra(s)'} · ${brl(r.valor)} · ${linkCliente(r.telefone)}${linkPainel(r) ? `\n   🛠️ Abrir no painel: ${linkPainel(r)}` : ''}`);
  if (painel.length) linhas.push('', '✅ *Fixo sem cobrança já cancelado neste dia* (não tem nada para devolver, só avisar o grupo):');
  for (const f of painel) linhas.push(`• ${f.nome} · ${f.inicio} às ${f.fim} · ${f.quadras >= 2 ? 'Quadras 1 e 2' : 'Quadra ' + (f.quadra || 1)}`);
  return linhas.join('\n');
}
function avisarFixosAfetados(ev, rows, painel) { enviar(textoAfetados(ev, rows, painel)).catch((e) => console.error('[aviso whatsapp]', e.message)); }

function textoRenovacao(m, rows, link, ate) {
  const porItem = {};
  for (const r of rows) {
    const k = `${DIAS[new Date(r.data + 'T12:00:00Z').getUTCDay()]} ${r.inicio} às ${r.fim} · ${r.quadras} quadra${r.quadras > 1 ? 's' : ''}`;
    (porItem[k] = porItem[k] || []).push(r.data.slice(8) + '/' + r.data.slice(5, 7));
  }
  const mesNome = new Date(rows[0].data + 'T12:00:00Z').toLocaleDateString('pt-BR', { month: 'long', timeZone: 'UTC' });
  const linhas = [`🔁 *Renovação do fixo · ${mesNome}*`, `${m.resp} · ${m.telefone}`];
  for (const [k, ds] of Object.entries(porItem)) linhas.push(`• ${k}: ${ds.join(', ')}`);
  linhas.push(`${brl(m.valor_pix)} · pagar até ${ate}`);
  linhas.push(`🔗 Link de pagamento: ${link}`);
  let n = String(m.telefone || '').replace(/\D/g, ''); if (n.length === 10 || n.length === 11) n = '55' + n;
  const msg = `Olá, ${String(m.resp || '').split(' ')[0]}! Seu fixo da Arena Kanoa de ${mesNome} já está separado pra você 🎾. Para manter os horários, é só pagar o PIX neste link até ${ate}: ${link}`;
  if (n) linhas.push(`👉 Mandar pro cliente: https://wa.me/${n}?text=${encodeURIComponent(msg)}`);
  linhas.push('Se não pagar até lá, os horários são liberados.');
  return linhas.join('\n');
}
function textoNaoRenovou(m, rows) {
  const mesNome = new Date(rows[0].data + 'T12:00:00Z').toLocaleDateString('pt-BR', { month: 'long', timeZone: 'UTC' });
  return `⏱️ *Fixo não renovado*\n${m.resp} · ${m.telefone}\nOs horários de ${mesNome} foram liberados no site.`;
}

function textoSaldo(r, restante, link) {
  const quando = r.datasTxt || dataBR(r.data);
  const linhas = ['💰 *Link do restante do evento*', `${r.espaco === 'arena' ? 'Arena Completa' : 'Quiosque'} · ${quando}`, `${r.resp} · ${r.telefone}`, `Restante: ${brl(restante)} (total ${brl(r.valor)})`, `🔗 ${link}`];
  let n = String(r.telefone || '').replace(/\D/g, ''); if (n.length === 10 || n.length === 11) n = '55' + n;
  const msg = `Olá, ${String(r.resp || '').split(' ')[0]}! Tudo pronto pro seu evento na Arena Kanoa 🎉. Segue o link pra pagar o restante (${brl(restante)}) pelo PIX: ${link}`;
  if (n) linhas.push(`👉 Mandar pro cliente: https://wa.me/${n}?text=${encodeURIComponent(msg)}`);
  return linhas.join('\n');
}
function textoCobranca(r, valor, link) {
  const onde = r.tipo === 'evento' ? `${r.espaco === 'quiosque' ? 'Quiosque' : 'Arena Completa'} · ${dataBR(r.data)}` : `${r.quadras_num ? 'Quadra ' + String(r.quadras_num).replace(',', ' e ') : 'Quadra'} · ${dataBR(r.data)} · ${r.inicio} às ${r.fim}`;
  const linhas = ['💳 *PIX da reserva pronto* (cobrança 24h antes)', onde, `${r.resp || ''}${r.telefone ? ' · ' + r.telefone : ''}`, `Valor: ${brl(valor)}`, `Link: ${link}`];
  let n = String(r.telefone || '').replace(/\D/g, ''); if (n.length === 10 || n.length === 11) n = '55' + n;
  const msg = `Olá, ${String(r.resp || '').split(' ')[0]}! Segue o link pra pagar sua reserva na Arena Kanoa (${brl(valor)}) pelo PIX: ${link}`;
  if (n) linhas.push(`👉 Mandar pro cliente: https://wa.me/${n}?text=${encodeURIComponent(msg)}`);
  return linhas.join('\n');
}
function textoEstorno(r, tipo, valor) {
  const quadra = r.tipo === 'quadra';
  const onde = quadra ? `${r.quadras_num ? 'Quadra ' + String(r.quadras_num).replace(',', ' e ') : r.quadras + ' quadra(s)'} · ${dataBR(r.data)} · ${r.inicio} às ${r.fim}`
    : r.tipo === 'fixo' ? `Fixo mensal · a partir de ${dataBR(r.data)}` : `${r.espaco === 'arena' ? 'Arena Completa' : 'Quiosque'} · ${r.datasTxt || dataBR(r.data)}`;
  const cab = tipo === 'parcial' ? `↩️ *Devolução parcial de ${brl(valor)}* no Mercado Pago (a reserva continua)`
    : tipo === 'saldo' ? `↩️ *PIX do restante devolvido* (${brl(valor)}): o evento continua, mas falta receber`
    : tipo === 'charged_back' ? '⚠️ *PIX contestado no banco!* Reserva cancelada e horário liberado'
    : '↩️ *PIX devolvido no Mercado Pago:* reserva cancelada e horário liberado';
  const linhas = [cab, onde, `${r.resp} · ${r.telefone}`];
  const wa = linkCliente(r.telefone); if (wa) linhas.push(`👉 Chamar no WhatsApp: ${wa}`);
  return linhas.join('\n');
}
module.exports = { linkPainel, textoPainel, textoCobranca, textoEstorno, textoSaldo, textoRenovacao, textoNaoRenovou, avisarReserva, avisarFixo, avisarFixosAfetados, textoFixo, textoAfetados, enviar, texto, destinos, setDestinos, normFone };
