const assert = require('node:assert');
const { test, after } = require('node:test');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

// Mensagem mandada pelo celular ou WhatsApp Web (fora do painel): com silencio_celular_horas > 0, ela
// entra no histórico e o bot fica quieto naquela conversa; com 0 (o padrão, ex.: Nazagás), nada muda.
const diretorioTeste = fs.mkdtempSync(path.join(os.tmpdir(), 'chatdigital-e5celular-teste-'));
process.env.CHATDIGITAL_DB = path.join(diretorioTeste, 'teste.db');
process.env.CHATDIGITAL_NEGOCIO = path.join(diretorioTeste, 'negocio.json');
process.env.CHATDIGITAL_FLUXO = path.join(diretorioTeste, 'fluxo.json');
process.env.SESSION_SECRET = 'segredo-de-teste';
process.env.NUMEROS_TESTE = '';
const negocio = { nome: 'Loja Exemplo', formas_pagamento: ['Pix'], produtos: [], faq: [] };
const gravarNegocio = (extra = {}) => fs.writeFileSync(process.env.CHATDIGITAL_NEGOCIO, JSON.stringify({ ...negocio, ...extra }));
gravarNegocio();
fs.copyFileSync(path.join(__dirname, '..', 'config', 'fluxo.json'), process.env.CHATDIGITAL_FLUXO);

const { db } = require('../src/db');
const { tratarMensagemRecebida } = require('../src/bot');
const { carregarFluxo } = require('../src/fluxo');
const { listarMensagens } = require('../src/conversas');

const enviadas = [];
const LID = '99887766554433@lid';
const sock = {
  sendMessage: async (numero, conteudo) => {
    enviadas.push({ numero, texto: conteudo.text });
    return { key: { id: `E${enviadas.length}`, fromMe: true, remoteJid: numero } };
  },
  // o número 5581900000003 tem este @lid (como o Baileys 7 guarda)
  signalRepository: { lidMapping: { getLIDForPN: async (pn) => (pn === '5581900000003@s.whatsapp.net' ? LID : null) } },
};
let ids = 0;
const chega = (numero, texto, extra = {}) => tratarMensagemRecebida(
  sock, { key: { remoteJid: numero, id: `C${++ids}`, fromMe: false, ...extra }, message: { conversation: texto }, pushName: 'Fulano' },
  negocio, carregarFluxo(), { canalId: 1 },
);
const peloCelular = (numero, texto, extra = {}) => tratarMensagemRecebida(
  sock, { key: { remoteJid: numero, id: `P${++ids}`, fromMe: true, ...extra }, message: { conversation: texto } },
  negocio, carregarFluxo(), { canalId: 1 },
);
const conversa = (numero) => db.prepare('SELECT * FROM conversas WHERE numero = ?').get(numero);

after(() => {
  db.close();
  fs.rmSync(diretorioTeste, { recursive: true, force: true });
});

test('desligado (padrão): mensagem pelo celular não é guardada e o bot responde normalmente', async () => {
  const numero = '5581900000001@s.whatsapp.net';
  await peloCelular(numero, 'Oi, aqui é do fornecedor?');
  assert.strictEqual(conversa(numero), undefined, 'nada guardado');
  await chega(numero, 'Sim, pode falar');
  assert.strictEqual(enviadas.length, 1, 'o bot mandou o menu');
});

test('ligado (12 h): fica no histórico, o bot não responde e a conversa não vai para a Fila', async () => {
  gravarNegocio({ silencio_celular_horas: 12 });
  enviadas.length = 0;
  const numero = '5581900000002@s.whatsapp.net';
  await peloCelular(numero, 'Bom dia, o pedido de etiquetas saiu?');
  const c = conversa(numero);
  const [minha] = listarMensagens(c.id);
  assert.strictEqual(minha.remetente, 'atendente');
  assert.strictEqual(minha.texto, '📱 Pelo celular: Bom dia, o pedido de etiquetas saiu?');
  assert.strictEqual(c.aberta_em, null, 'não abre atendimento');
  const ate = new Date(c.bot_quieto_ate).getTime() - Date.now();
  assert.ok(ate > 11.9 * 3600000 && ate <= 12 * 3600000, 'quieto por 12 h');

  await chega(numero, 'Saiu ontem, chega amanhã');
  assert.strictEqual(enviadas.length, 0, 'o bot ficou quieto');
  assert.strictEqual(conversa(numero).aberta_em, null, 'fora da Fila');
  assert.strictEqual(conversa(numero).status, 'bot');
  assert.strictEqual(listarMensagens(c.id).at(-1).texto, 'Saiu ontem, chega amanhã', 'a resposta fica no histórico');

  // mesma mensagem de novo (ex.: o painel já tinha guardado esse id): não duplica
  const ultimaMinha = listarMensagens(c.id).find((m) => m.remetente === 'atendente');
  await tratarMensagemRecebida(sock, { key: { remoteJid: numero, id: ultimaMinha.wa_id, fromMe: true }, message: { conversation: 'x' } }, negocio, carregarFluxo());
  assert.strictEqual(listarMensagens(c.id).filter((m) => m.remetente === 'atendente').length, 1);

  // passou o prazo: o bot volta a atender
  db.prepare('UPDATE conversas SET bot_quieto_ate = ? WHERE numero = ?').run(new Date(Date.now() - 1000).toISOString(), numero);
  await chega(numero, 'oi');
  assert.strictEqual(enviadas.length, 1, 'depois do prazo, o bot respondeu');
});

test('o mesmo contato em @lid: escrevi para o número, a resposta chega pelo @lid e o bot fica quieto', async () => {
  enviadas.length = 0;
  await chega(LID, 'oi', { remoteJidAlt: '5581900000003@s.whatsapp.net' }); // conversa antiga em @lid
  enviadas.length = 0;
  await peloCelular('5581900000003@s.whatsapp.net', 'Te mando o orçamento à tarde');
  assert.strictEqual(conversa('5581900000003@s.whatsapp.net'), undefined, 'não cria conversa fantasma');
  assert.strictEqual(listarMensagens(conversa(LID).id).at(-1).texto, '📱 Pelo celular: Te mando o orçamento à tarde');
  await chega(LID, 'Combinado', { remoteJidAlt: '5581900000003@s.whatsapp.net' });
  assert.strictEqual(enviadas.length, 0);
});

test('grupo, reação e mensagem vazia pelo celular são ignorados', async () => {
  await peloCelular('120363000000000000@g.us', 'oi grupo');
  await tratarMensagemRecebida(sock, { key: { remoteJid: '5581900000004@s.whatsapp.net', id: 'R1', fromMe: true }, message: { reactionMessage: { text: '👍', key: { id: 'X' } } } }, negocio, carregarFluxo());
  assert.strictEqual(conversa('120363000000000000@g.us'), undefined);
  assert.strictEqual(conversa('5581900000004@s.whatsapp.net'), undefined);
});
