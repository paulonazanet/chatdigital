const assert = require('node:assert');
const { test, before, after } = require('node:test');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const diretorioTeste = fs.mkdtempSync(path.join(os.tmpdir(), 'chatdigital-whatsapp-teste-'));
process.env.CHATDIGITAL_DB = path.join(diretorioTeste, 'teste.db');
process.env.SESSION_SECRET = 'segredo-de-teste';

const { app } = require('../src/server');
const whatsappStatus = require('../src/whatsapp-status');

let servidor;
let baseUrl;

function extrairCookie(resposta) {
  const bruto = resposta.headers.get('set-cookie');
  return bruto ? bruto.split(';')[0] : null;
}

before(async () => {
  await new Promise((resolve) => {
    servidor = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${servidor.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  await new Promise((resolve) => servidor.close(resolve));
  // fecha o banco antes de apagar a pasta: aberto, o Windows não deixa apagar (EPERM)
  const banco = require.cache[require.resolve('../src/db')];
  if (banco) banco.exports.db.close();
  fs.rmSync(diretorioTeste, { recursive: true, force: true });
});

test('Configurações > WhatsApp: mostra desconectado, depois QR Code, depois conectado', async () => {
  let resp = await fetch(`${baseUrl}/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ nome: 'Paulo Admin', email: 'admin@teste.com', senha: '123456' }),
    redirect: 'manual',
  });
  const cookieAdmin = extrairCookie(resp);

  // sem QR ainda (ex.: servidor acabou de subir)
  resp = await fetch(`${baseUrl}/painel/configuracoes/whatsapp`, { headers: { cookie: cookieAdmin } });
  assert.strictEqual(resp.status, 200);
  assert.match(await resp.text(), /desconectado e nenhum QR Code disponível/);

  resp = await fetch(`${baseUrl}/painel/configuracoes/whatsapp/qr.png`, { headers: { cookie: cookieAdmin } });
  assert.strictEqual(resp.status, 404, 'sem QR gerado ainda, a imagem não deve existir');

  // Baileys manda um QR
  whatsappStatus.definirQr('string-qualquer-do-baileys');

  resp = await fetch(`${baseUrl}/painel/configuracoes/whatsapp`, { headers: { cookie: cookieAdmin } });
  const html = await resp.text();
  assert.match(html, /Aparelhos conectados/);
  assert.match(html, /\/painel\/configuracoes\/whatsapp\/qr\.png/);

  resp = await fetch(`${baseUrl}/painel/configuracoes/whatsapp/qr.png`, { headers: { cookie: cookieAdmin } });
  assert.strictEqual(resp.status, 200);
  assert.strictEqual(resp.headers.get('content-type'), 'image/png');

  // conecta de verdade
  whatsappStatus.definirConectado();

  resp = await fetch(`${baseUrl}/painel/configuracoes/whatsapp`, { headers: { cookie: cookieAdmin } });
  assert.match(await resp.text(), /WhatsApp conectado/);

  resp = await fetch(`${baseUrl}/painel/configuracoes/whatsapp/qr.png`, { headers: { cookie: cookieAdmin } });
  assert.strictEqual(resp.status, 404, 'depois de conectar não deve sobrar QR antigo');

  // o mesmo WhatsApp lido num 2o número (02/12/2026): o novo é desligado sozinho e a tela explica
  whatsappStatus.definirConectado(1, '5581999990000');
  const canais = require('../src/canais');
  const novo = canais.criarCanal('Repetido');
  assert.strictEqual(whatsappStatus.canalComMesmoNumero(novo.id, '5581999990000'), 1);
  assert.strictEqual(whatsappStatus.canalComMesmoNumero(novo.id, '5581888880000'), null, 'outro WhatsApp não é repetido');
  assert.strictEqual(whatsappStatus.canalComMesmoNumero(1, '5581999990000'), null, 'o próprio número não conta');
  await require('../src/bot').desligarRepetido(novo, null, null, '5581999990000', 1);
  assert.strictEqual(canais.obterCanal(novo.id).ativo, 0);
  assert.strictEqual(canais.obterCanal(1).ativo, 1, 'o mais antigo continua ligado');
  resp = await fetch(`${baseUrl}/painel/configuracoes/whatsapp`, { headers: { cookie: cookieAdmin } });
  const htmlRepetido = await resp.text();
  assert.match(htmlRepetido, /Desligado sozinho: o QR Code foi lido com o mesmo WhatsApp do número <strong>Principal<\/strong>/);
  assert.match(htmlRepetido, /5581999990000/);
  // ao conectar de novo (agora com outro WhatsApp), o aviso some
  whatsappStatus.definirConectado(novo.id, '5581888880000');
  assert.strictEqual(whatsappStatus.obterRepetido(novo.id), null);

  // atendente sem gerenciar_configuracoes não acessa (mesma proteção da tela de Configurações)
  await fetch(`${baseUrl}/painel/atendentes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', cookie: cookieAdmin },
    body: new URLSearchParams({ nome: 'Carlos', email: 'carlos@teste.com', senha: '123456', papel: 'atendente' }),
  });
  resp = await fetch(`${baseUrl}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email: 'carlos@teste.com', senha: '123456' }),
    redirect: 'manual',
  });
  const cookieCarlos = extrairCookie(resp);

  resp = await fetch(`${baseUrl}/painel/configuracoes/whatsapp`, { headers: { cookie: cookieCarlos } });
  assert.strictEqual(resp.status, 403);

  console.log('OK: Configurações > WhatsApp — desconectado, QR Code, conectado, permissão');
});

test('sessão encerrada pelo WhatsApp (401): a pasta velha é guardada ao lado, pra aparecer QR novo', () => {
  const { guardarSessaoEncerrada } = require('../src/bot');
  const pasta = path.join(diretorioTeste, 'auth-encerrada-teste');
  // sem creds.json (pasta nova, nunca leu QR): nada a guardar, o bot fica parado
  fs.mkdirSync(pasta, { recursive: true });
  assert.strictEqual(guardarSessaoEncerrada(pasta), null);
  assert.ok(fs.existsSync(pasta));
  // com sessão: vai para "<pasta>-encerrada" e a pasta some (o próximo início mostra QR)
  fs.writeFileSync(path.join(pasta, 'creds.json'), '{"velha":1}');
  assert.strictEqual(guardarSessaoEncerrada(pasta), `${pasta}-encerrada`);
  assert.ok(!fs.existsSync(pasta));
  assert.strictEqual(fs.readFileSync(path.join(`${pasta}-encerrada`, 'creds.json'), 'utf8'), '{"velha":1}');
  // de novo: a guardada anterior é trocada pela mais nova (uma só por número)
  fs.mkdirSync(pasta);
  fs.writeFileSync(path.join(pasta, 'creds.json'), '{"velha":2}');
  assert.strictEqual(guardarSessaoEncerrada(pasta), `${pasta}-encerrada`);
  assert.strictEqual(fs.readFileSync(path.join(`${pasta}-encerrada`, 'creds.json'), 'utf8'), '{"velha":2}');
});
