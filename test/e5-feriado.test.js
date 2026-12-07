const assert = require('node:assert');
const { test, after } = require('node:test');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

// Feriado com mensagem própria: o cliente recebia dois "estamos fechados" seguidos (a do feriado, pelo
// bloco Horário do fluxo, e a do setor fechado). Agora vai só a do feriado; fora do horário num dia
// comum continua indo a do setor.
const diretorioTeste = fs.mkdtempSync(path.join(os.tmpdir(), 'chatdigital-e5feriado-teste-'));
process.env.CHATDIGITAL_DB = path.join(diretorioTeste, 'teste.db');
process.env.CHATDIGITAL_NEGOCIO = path.join(diretorioTeste, 'negocio.json');
process.env.SESSION_SECRET = 'segredo-de-teste';
process.env.NUMEROS_TESTE = '';
const negocio = { nome: 'Gás Exemplo', formas_pagamento: ['Pix'], produtos: [], faq: [] };
fs.writeFileSync(process.env.CHATDIGITAL_NEGOCIO, JSON.stringify(negocio));

const { db } = require('../src/db');
const { tratarMensagemRecebida } = require('../src/bot');
const feriados = require('../src/feriados');
const { criarSetor } = require('../src/setores');

// fluxo como o da Nazagás: Horário; fora do horário vai direto para o setor Geral, sem texto
const fluxo = {
  inicio: 'inicio',
  nos: {
    inicio: { tipo: 'inicio', proximo: 'h' },
    h: { tipo: 'horario', janelas: ['0,1,2,3,4,5,6 00:00-23:59'], dentro: 'menu', fora: 'atendente' },
    menu: { tipo: 'fim', texto: 'Estamos abertos' },
    atendente: { tipo: 'transferir', setor: 'Geral' },
  },
};
const MSG_SETOR = 'A loja está fechada agora. Nosso horário é de segunda a sábado.';
const setorId = (db.prepare("SELECT id FROM setores WHERE nome = 'Geral'").get() || criarSetor('Geral')).id;
// horário próprio que nunca está aberto agora (um dia da semana diferente de hoje)
const outroDia = (new Date().getDay() + 3) % 7;
db.prepare('UPDATE setores SET horario = ?, mensagem_fora_horario = ? WHERE id = ?')
  .run(JSON.stringify([`${outroDia} 08:00-09:00`]), MSG_SETOR, setorId);

const enviadas = [];
const sock = { sendMessage: async (numero, conteudo) => { enviadas.push(conteudo.text); return { key: { id: `E${enviadas.length}` } }; } };
let ids = 0;
const chega = (numero, texto) => tratarMensagemRecebida(sock, { key: { remoteJid: numero, id: `C${++ids}`, fromMe: false }, message: { conversation: texto }, pushName: 'Maria' }, negocio, fluxo);

const hoje = new Date();
const dataHoje = `${hoje.getFullYear()}-${String(hoje.getMonth() + 1).padStart(2, '0')}-${String(hoje.getDate()).padStart(2, '0')}`;
// se hoje já for um feriado do banco (não deve, o banco é novo), desliga
for (let f = feriados.feriadoAgora(); f; f = feriados.feriadoAgora()) feriados.atualizarFeriado(f.id, { ...f, ativo: 0 });

after(() => {
  db.close();
  fs.rmSync(diretorioTeste, { recursive: true, force: true });
});

test('feriado com mensagem: sai só a do feriado, não a do setor fechado', async () => {
  const id = feriados.criarFeriado({ nome: 'Hoje', data: dataHoje, repete_ano: 0, dia_inteiro: 1, hora_inicio: null, hora_fim: null, tem_expediente: 0, mensagem: 'Hoje é feriado, {{negocio.nome}} fechada! Deixe seu pedido.', ativo: 1 });
  try {
    enviadas.length = 0;
    await chega('5581911110001@s.whatsapp.net', 'oi');
    assert.deepStrictEqual(enviadas, ['Hoje é feriado, Gás Exemplo fechada! Deixe seu pedido.']);
  } finally {
    feriados.excluirFeriado(id);
  }
});

test('feriado sem mensagem própria: vai a do setor (o cliente nunca fica sem resposta)', async () => {
  const id = feriados.criarFeriado({ nome: 'Hoje sem texto', data: dataHoje, repete_ano: 0, dia_inteiro: 1, hora_inicio: null, hora_fim: null, tem_expediente: 0, mensagem: '', ativo: 1 });
  try {
    enviadas.length = 0;
    await chega('5581911110002@s.whatsapp.net', 'oi');
    assert.deepStrictEqual(enviadas, [MSG_SETOR]);
  } finally {
    feriados.excluirFeriado(id);
  }
});

test('dia comum, setor fechado: continua indo a mensagem do setor', async () => {
  const fluxoFechado = { ...fluxo, nos: { ...fluxo.nos, h: { ...fluxo.nos.h, janelas: [`${outroDia} 08:00-09:00`] } } };
  enviadas.length = 0;
  await tratarMensagemRecebida(sock, { key: { remoteJid: '5581911110003@s.whatsapp.net', id: `C${++ids}`, fromMe: false }, message: { conversation: 'oi' } }, negocio, fluxoFechado);
  assert.deepStrictEqual(enviadas, [MSG_SETOR]);
});
