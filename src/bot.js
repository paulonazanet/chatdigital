const pino = require('pino');
const qrcode = require('qrcode-terminal');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  downloadMediaMessage,
  DisconnectReason,
  fetchLatestWaWebVersion,
} = require('@whiskeysockets/baileys');

const { processarMensagem, transferirParaHumano, obterEstadoConversa, iniciarFluxo } = require('./flow-engine');
const { tratarRespostaAEnvio } = require('./resposta-envio');
const { atualizarRecibos } = require('./envios');
const { carregarFluxo } = require('./fluxo');
const {
  registrarMensagem,
  sincronizarConversa,
  definirNumeroExibicao,
  definirNomeDoPerfil,
  acharMensagemPorWaId,
  registrarReacao,
  silenciarBot,
  botQuieto,
  conversaExistente,
} = require('./conversas');
const { definirSocket } = require('./socket-atual');
const { situacaoDoNumero } = require('./contatos');
const { salvarBufferDeMidia } = require('./midia');
const whatsappStatus = require('./whatsapp-status');
const { numeroPermitido, construirVerificadorNumeroPermitido } = require('./modo-teste');

// pasta de login de cada número: o Principal usa "auth" (a de sempre), os outros "auth-numero-<id>"
const pastaDoCanal = (canal) => require('./caminhos').pastaAuth(canal.pasta || 'auth');
const canaisParados = new Set(); // números desligados na tela: não reconectam
const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });

const AVISO_MIDIA_RECEBIDA =
  (rotulo) => `Recebemos ${rotulo} sua! Um atendente já foi avisado e já já te responde por aqui. 🙂`;
const AVISO_MIDIA_NAO_SUPORTADA =
  (rotulo) =>
    `Recebemos ${rotulo} sua! No momento não conseguimos abrir esse tipo de arquivo automaticamente, mas um atendente já foi avisado e já já te responde por aqui. 🙂`;

// Só processa conversa 1:1 de verdade. `@s.whatsapp.net` é o formato clássico (número de
// telefone); `@lid` é o formato mais novo do WhatsApp (Linked ID, usado com contatos que não têm
// o número salvo/visível) — vimos isso acontecer de verdade num teste. Tudo o mais (grupos
// `@g.us`, o Status/stories em `status@broadcast`, listas de transmissão, canais `@newsletter`)
// não é uma conversa com um cliente e não deve virar atendimento.
function ehConversaDeCliente(numero) {
  // `@instagram`: conversa do Direct do Instagram (E4), "<IGSID>@instagram"
  return Boolean(numero) && (numero.endsWith('@s.whatsapp.net') || numero.endsWith('@lid') || numero.endsWith('@instagram'));
}

// Modo de teste (NUMEROS_TESTE no .env): regra em src/modo-teste.js, que também vale pras
// mensagens automáticas que o sistema manda sozinho.

// Imagem/vídeo/áudio (e figurinha, que é só uma imagem) a gente baixa de verdade e mostra pro
// atendente no histórico da fila. Documento em geral pode ser qualquer tipo de arquivo — mostrar/
// baixar automaticamente merece mais cuidado (segurança) do que deu pra fazer nesta rodada — mas
// PDF é comum o bastante (nota, comprovante) que vale a exceção.
const TIPOS_MIDIA_SUPORTADOS = [
  { chave: 'imageMessage', tipo: 'imagem', rotulo: 'a imagem' },
  { chave: 'videoMessage', tipo: 'video', rotulo: 'o vídeo' },
  { chave: 'audioMessage', tipo: 'audio', rotulo: 'o áudio' },
  { chave: 'stickerMessage', tipo: 'imagem', rotulo: 'a figurinha' },
];

function identificarMidia(mensagem) {
  for (const item of TIPOS_MIDIA_SUPORTADOS) {
    if (mensagem[item.chave]) return item;
  }
  if (mensagem.documentMessage) {
    // `tipo` fica null mesmo sendo PDF pra caber na coluna midia_tipo do banco (só aceita
    // imagem/video/audio) — o arquivo ainda é baixado e mostrado como link genérico no histórico
    // graças ao `baixavel` abaixo, ver routes/fila.js pro mesmo padrão do lado de enviar.
    const ehPdf = mensagem.documentMessage.mimetype === 'application/pdf';
    return { chave: 'documentMessage', tipo: null, baixavel: ehPdf, rotulo: 'o documento' };
  }
  return null;
}

// O cliente respondeu citando uma mensagem: o contextInfo vem no tipo da mensagem (texto, imagem...)
function mensagemCitada(numero, mensagem) {
  const conteudo = Object.values(mensagem).find((v) => v && typeof v === 'object' && v.contextInfo?.stanzaId);
  return conteudo ? acharMensagemPorWaId(numero, conteudo.contextInfo.stanzaId) : null;
}

// O bot acabou de mandar a mensagem do feriado (bloco Horário do fluxo)? Compara os trechos fixos
// do texto, sem as variáveis ({{cliente.nome}} etc.), com o que saiu nesta resposta.
function jaMandouMensagemDoFeriado(textoEnviado) {
  const feriado = require('./feriados').feriadoAgora();
  if (!feriado?.mensagem || !textoEnviado) return false;
  const trechos = feriado.mensagem.split(/\{\{[^}]*\}\}/).map((t) => t.trim()).filter(Boolean);
  return trechos.length > 0 && trechos.every((t) => textoEnviado.includes(t));
}

// `textoEnviado`: o que o bot mandou nesta mesma resposta (pra não repetir aviso de fechado)
async function avisarSeSemAtendente(sock, numero, negocio, sincronizacao, textoEnviado = '') {
  // setor fora do horário próprio (ou feriado): manda o aviso do setor. Num feriado em que o bot já
  // mandou a mensagem do feriado, não manda a do setor também (eram dois "estamos fechados" seguidos)
  if (sincronizacao?.mensagemForaDoHorario && jaMandouMensagemDoFeriado(textoEnviado)) return;
  if (sincronizacao?.mensagemForaDoHorario) {
    if (await enviarComSeguranca(sock, numero, sincronizacao.mensagemForaDoHorario)) {
      registrarMensagem(numero, 'bot', sincronizacao.mensagemForaDoHorario);
    }
    return;
  }
  if (!sincronizacao?.semAtendenteDisponivel || !negocio.mensagem_sem_atendente_disponivel) return;
  if (await enviarComSeguranca(sock, numero, negocio.mensagem_sem_atendente_disponivel)) {
    registrarMensagem(numero, 'bot', negocio.mensagem_sem_atendente_disponivel);
  }
}

// Botões e lista (E4, 4a parte): só na API oficial e no Instagram, e só se não foi desligado em
// Configurações > WhatsApp. O texto do histórico continua o numerado.
function opcoesParaBotoes(numero, texto, negocio, fluxo) {
  if (negocio.botoes_interativos === false) return null;
  if (!String(numero).endsWith('@instagram') && !require('./socket-atual').usaOficial(numero)) return null;
  const ids = require('./flow-engine').opcoesEsperadas(numero, fluxo, negocio);
  return ids ? require('./opcoes-interativas').extrairOpcoes(texto, ids) : null;
}

async function enviarComSeguranca(sock, numero, texto, interativo = null) {
  try {
    await sock.sendMessage(numero, interativo ? { text: texto, interativo } : { text: texto });
    return true;
  } catch (erro) {
    console.error(`Falha ao enviar mensagem para ${numero}:`, erro);
    return false;
  }
}

/**
 * Trata uma mensagem que chegou do WhatsApp (cliente escreveu, mandou mídia ou reagiu). Separado do
 * evento do Baileys pra dar pra testar sem conexão de verdade.
 */
// `canalId`: por qual número (E4, 3a parte) a mensagem chegou; a conversa passa a responder por ele
async function tratarMensagemRecebida(sock, msg, negocio, fluxo, { canalId = null } = {}) {
  if (!msg.message) return;
  if (msg.key.fromMe) return tratarMensagemPeloCelular(sock, msg, { canalId });
  const numero = msg.key.remoteJid;
  if (!ehConversaDeCliente(numero)) return; // ignora grupos, Status, canais etc.
  if (!numeroPermitido(numero, msg.key.remoteJidAlt)) return; // modo de teste: ignora quem não está na lista

  // Contatos: bloqueado = nada é guardado nem respondido; ignorado = guarda no histórico, mas o
  // bot não responde e não abre atendimento (ex.: família, fornecedor)
  const situacao = situacaoDoNumero(numero);
  if (situacao === 'bloqueado') return;

  // reação do cliente (emoji numa mensagem): marca na mensagem do histórico, não abre atendimento
  if (msg.message.reactionMessage) {
    const alvo = acharMensagemPorWaId(numero, msg.message.reactionMessage.key?.id);
    if (alvo) registrarReacao(alvo.id, 'cliente', msg.message.reactionMessage.text);
    return;
  }

  const texto =
    msg.message.conversation ||
    msg.message.extendedTextMessage?.text ||
    '';
  // botão ou item de lista tocado (API oficial / Instagram): o fluxo recebe o número da opção, o
  // histórico mostra o que o cliente tocou
  const textoDoHistorico = msg.textoParaHistorico || texto;
  // id no WhatsApp (pra citar/reagir depois) e a mensagem que o cliente citou, se citou
  const extra = { waId: msg.key.id, citadaId: mensagemCitada(numero, msg.message)?.id, canalId };
  // fluxo do número por onde chegou (cada número pode ter o seu bot)
  if (canalId) fluxo = require('./fluxo').carregarFluxoDoCanal(canalId);

  // bot quieto: alguém da empresa falou com essa pessoa pelo celular há pouco (ver
  // tratarMensagemPeloCelular). Guarda no histórico, sem bot e sem Fila. Se a conversa já está com
  // atendente, segue o normal (o bot já não responde e a Fila precisa saber).
  const quieto = situacao !== 'ignorado' && (botQuieto(numero) || (!!msg.key.remoteJidAlt && botQuieto(msg.key.remoteJidAlt)))
    && !obterEstadoConversa(numero, fluxo).humano;
  if (situacao === 'ignorado' || quieto) {
    const rotulo = texto ? null : identificarMidia(msg.message)?.rotulo;
    if (texto || rotulo) {
      registrarMensagem(numero, 'cliente', texto || `[cliente enviou ${rotulo}]`, null, null, { ...extra, semAtendimento: true });
    }
    return;
  }

  if (!texto) {
    const midiaInfo = identificarMidia(msg.message);
    if (!midiaInfo) return; // outro tipo de evento sem conteúdo processável (ex.: reação)

    let midiaBaixada = null;
    if (midiaInfo.tipo || midiaInfo.baixavel) {
      try {
        // API oficial (E4): a mídia vem com o próprio jeito de baixar; no celular, pelo Baileys
        const buffer = msg.baixarMidia
          ? await msg.baixarMidia()
          : await downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
        const mimetype = msg.message[midiaInfo.chave]?.mimetype;
        midiaBaixada = { tipo: midiaInfo.tipo, url: salvarBufferDeMidia(buffer, mimetype) };
      } catch (erro) {
        console.error(`Falha ao baixar ${midiaInfo.rotulo} de ${numero}:`, erro);
      }
    }

    registrarMensagem(numero, 'cliente', `[cliente enviou ${midiaInfo.rotulo}]`, midiaBaixada, null, extra);
    if (msg.key.remoteJidAlt) definirNumeroExibicao(numero, msg.key.remoteJidAlt.replace('@s.whatsapp.net', ''));
    definirNomeDoPerfil(numero, msg.pushName);
    const vinhaDoBot = !obterEstadoConversa(numero, fluxo).humano;
    transferirParaHumano(numero, fluxo);
    const sincronizacao = sincronizarConversa(numero, fluxo, { vinhaDoBot });
    // o aviso só vai quando é a mídia que tira o cliente do bot; se a conversa já está com
    // atendente (aguardando ou atendendo), ele vê a mídia na tela e o aviso só alongava a
    // conversa (pedido do Carlos, 13/10)
    if (vinhaDoBot) {
      const aviso = midiaBaixada ? AVISO_MIDIA_RECEBIDA(midiaInfo.rotulo) : AVISO_MIDIA_NAO_SUPORTADA(midiaInfo.rotulo);
      if (await enviarComSeguranca(sock, numero, aviso)) {
        registrarMensagem(numero, 'bot', aviso);
      }
    }
    await avisarSeSemAtendente(sock, numero, negocio, sincronizacao);
    return;
  }

  registrarMensagem(numero, 'cliente', textoDoHistorico, null, null, extra);
  if (msg.key.remoteJidAlt) definirNumeroExibicao(numero, msg.key.remoteJidAlt.replace('@s.whatsapp.net', ''));
  definirNomeDoPerfil(numero, msg.pushName);
  const vinhaDoBot = !obterEstadoConversa(numero, fluxo).humano;
  // resposta a um lembrete ou campanha (E3): SAIR, passar para atendente ou frase-chave
  const automatica = tratarRespostaAEnvio(numero, texto, { negocio, fluxo });
  if (automatica?.resposta) {
    if (await enviarComSeguranca(sock, numero, automatica.resposta)) registrarMensagem(numero, 'bot', automatica.resposta);
    return;
  }
  let resposta = null;
  if (automatica?.bloco) resposta = await iniciarFluxo({ numero, negocio, fluxo, bloco: automatica.bloco });
  else if (!automatica?.transferiu) resposta = await processarMensagem({ numero, texto, negocio, fluxo });
  const sincronizacao = sincronizarConversa(numero, fluxo, { vinhaDoBot });
  if (resposta) {
    registrarMensagem(numero, 'bot', resposta);
    await enviarComSeguranca(sock, numero, resposta, opcoesParaBotoes(numero, resposta, negocio, fluxo));
  }
  await avisarSeSemAtendente(sock, numero, negocio, sincronizacao, resposta || '');
}

/**
 * Mensagem que saiu do próprio número sem passar pelo painel: alguém da empresa escreveu pelo
 * celular ou pelo WhatsApp Web. O que o painel, o bot, os lembretes e as campanhas mandam chega do
 * Baileys como "append" e nem passa por aqui. Se a configuração `silencio_celular_horas` (Configurações
 * > WhatsApp) for maior que 0, a mensagem entra no histórico e o bot fica quieto nessa conversa por
 * esse tempo, pra não mandar o menu a quem o dono chamou (ex.: um fornecedor). Com 0, nada muda.
 */
async function tratarMensagemPeloCelular(sock, msg, { canalId = null } = {}) {
  const horas = Number(require('./negocio').carregarNegocio().silencio_celular_horas) || 0;
  if (horas <= 0) return;
  if (!ehConversaDeCliente(msg.key.remoteJid)) return;
  if (msg.message.reactionMessage || msg.message.protocolMessage) return;
  const texto = msg.message.conversation || msg.message.extendedTextMessage?.text || '';
  const rotulo = texto ? null : identificarMidia(msg.message)?.rotulo;
  if (!texto && !rotulo) return;
  // o mesmo contato pode ter dois endereços (o número e o @lid): a resposta dele pode chegar por
  // qualquer um, então o silêncio vale para os dois e a mensagem vai para a conversa que já existe
  const enderecos = [msg.key.remoteJid, msg.key.remoteJidAlt].filter(ehConversaDeCliente);
  const pn = enderecos.find((e) => e.endsWith('@s.whatsapp.net'));
  if (pn && !enderecos.some((e) => e.endsWith('@lid'))) {
    const lid = await sock?.signalRepository?.lidMapping?.getLIDForPN?.(pn).catch(() => null);
    if (lid) enderecos.push(lid);
  }
  if (enderecos.some((e) => situacaoDoNumero(e) === 'bloqueado')) return;
  if (enderecos.some((e) => acharMensagemPorWaId(e, msg.key.id))) return; // já está no histórico (saiu do painel)
  const numero = conversaExistente(enderecos) || enderecos.find((e) => e.endsWith('@lid')) || msg.key.remoteJid;
  registrarMensagem(numero, 'atendente', `📱 Pelo celular: ${texto || `[${rotulo}]`}`, null, null, {
    waId: msg.key.id, deMim: true, canalId, semAtendimento: true,
  });
  if (pn) definirNumeroExibicao(numero, pn.replace('@s.whatsapp.net', ''));
  silenciarBot(enderecos, horas);
}

// quedas seguidas de cada número (zera ao conectar), para espaçar as reconexões
const quedasSeguidas = new Map();

// versão atual do WhatsApp Web, guardada por 6 h; se não conseguir buscar, fica a da biblioteca
let versaoGuardada = null;
let versaoBuscadaEm = 0;
async function versaoDoWhatsAppWeb() {
  if (versaoGuardada && Date.now() - versaoBuscadaEm < 6 * 60 * 60 * 1000) return versaoGuardada;
  try {
    const { version, isLatest, error } = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(10000) });
    if (isLatest) {
      versaoGuardada = version;
      versaoBuscadaEm = Date.now();
      console.log(`Versão do WhatsApp Web: ${version.join('.')}`);
      return version;
    }
    console.error('Não consegui buscar a versão do WhatsApp Web, usando a da biblioteca:', error?.message || error);
  } catch (erro) {
    console.error('Não consegui buscar a versão do WhatsApp Web, usando a da biblioteca:', erro.message);
  }
  return versaoGuardada; // a última que deu certo, ou null (fica a da biblioteca)
}

async function iniciarBot(negocio, fluxoDoBoot, canal = { id: 1, nome: 'Principal', pasta: 'auth' }) {
  canaisParados.delete(canal.id);
  const { state, saveCreds } = await useMultiFileAuthState(pastaDoCanal(canal));

  // pede ao WhatsApp a versão atual do WhatsApp Web: com a versão fixa da biblioteca, quando o
  // WhatsApp aposenta a versão, a conexão cai em loop sem mostrar QR (aconteceu em 02/12/2026)
  const versao = await versaoDoWhatsAppWeb();

  const sock = makeWASocket({
    auth: state,
    logger,
    printQRInTerminal: false,
    ...(versao ? { version: versao } : {}),
  });
  definirSocket(sock, canal.id);

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log('\nEscaneie este QR Code no WhatsApp do número RESERVA (Aparelhos conectados > Conectar) — ou pela tela Configurações > WhatsApp do painel:\n');
      qrcode.generate(qr, { small: true });
      whatsappStatus.definirQr(qr, canal.id);
    }

    if (connection === 'close') {
      const codigo = lastDisconnect?.error?.output?.statusCode;
      const deveReconectar = codigo !== DisconnectReason.loggedOut;
      if (canaisParados.has(canal.id)) return; // desligado na tela: fica parado
      const motivo = `código ${codigo ?? '?'}${lastDisconnect?.error?.message ? `: ${lastDisconnect.error.message}` : ''}`;
      console.log(`Conexão do WhatsApp (${canal.nome}) fechada (${motivo}).`, deveReconectar ? 'Reconectando...' : 'Sessão encerrada pelo WhatsApp.');
      whatsappStatus.definirDesconectado(canal.id);
      if (!deveReconectar) {
        // o WhatsApp encerrou a sessão (aparelho tirado do celular ou derrubado por ele): com a pasta de
        // login velha, nunca mais aparece QR. Guarda a pasta ao lado e liga de novo, que mostra um QR novo
        // na tela. Sem sessão guardada (já era uma pasta nova), fica parado, pra não girar em volta.
        sock.ev.off('creds.update', saveCreds); // senão a sessão velha volta a ser gravada na pasta nova
        const guardada = guardarSessaoEncerrada(pastaDoCanal(canal));
        if (!guardada) return;
        console.log(`Sessão velha de "${canal.nome}" guardada em ${guardada}. Leia o QR novo em Configurações > WhatsApp.`);
        setTimeout(() => {
          if (!canaisParados.has(canal.id)) iniciarBot(negocio, fluxoDoBoot, canal);
        }, 2000);
        return;
      }
      // espera um pouco antes de tentar de novo (dobra a cada queda seguida, até 60 s): sem isso,
      // uma recusa do WhatsApp vira uma reconexão a cada 2 s, o dia inteiro
      const espera = Math.min(60000, 2000 * 2 ** Math.min(quedasSeguidas.get(canal.id) || 0, 5));
      quedasSeguidas.set(canal.id, (quedasSeguidas.get(canal.id) || 0) + 1);
      setTimeout(() => {
        if (!canaisParados.has(canal.id)) iniciarBot(negocio, fluxoDoBoot, canal);
      }, espera);
    } else if (connection === 'open') {
      quedasSeguidas.delete(canal.id);
      // o mesmo WhatsApp lido em dois números (o "+ Adicionar número" com o celular de um número que
      // já está aqui): cada mensagem chegaria pelos dois. Fica o mais antigo; o outro é desligado.
      const numero = String(sock.user?.id || '').split(/[:@]/)[0] || null;
      const outroId = whatsappStatus.canalComMesmoNumero(canal.id, numero);
      if (outroId !== null) {
        if (outroId < canal.id) {
          desligarRepetido(canal, sock, saveCreds, numero, outroId);
          return;
        }
        const outro = require('./canais').obterCanal(outroId);
        const sockOutro = require('./socket-atual').socketDoCanal(outroId);
        if (outro) desligarRepetido(outro, sockOutro, null, numero, canal.id);
      }
      whatsappStatus.definirConectado(canal.id, numero);
      console.log(`Bot da ${negocio.nome} (${canal.nome}) conectado e pronto para atender.`);
    }
  });

  // recibos de entregue/lido dos envios automáticos (E3)
  sock.ev.on('messages.update', (atualizacoes) => {
    try {
      atualizarRecibos(atualizacoes);
    } catch (erro) {
      console.error('Erro ao ler recibos de leitura:', erro.message);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    // relê o fluxo a cada lote de mensagens: o editor do painel só grava o arquivo, então sem isto
    // uma edição só valeria depois de reiniciar o serviço
    let fluxo = fluxoDoBoot;
    try {
      fluxo = carregarFluxo();
    } catch (erro) {
      console.error('Não consegui reler o fluxo, usando o último carregado:', erro.message);
    }

    for (const msg of messages) {
      await tratarMensagemRecebida(sock, msg, negocio, fluxo, { canalId: canal.id });
    }
  });

  return sock;
}

/**
 * Desliga um número que é o mesmo WhatsApp de outro já conectado: marca como desligado, tira o
 * aparelho da lista "Aparelhos conectados" do celular e apaga a pasta de login dele (ao ligar de
 * novo, aparece um QR novo). A pasta "auth" (a do Principal) nunca é apagada.
 */
async function desligarRepetido(canal, sock, saveCreds, numero, comCanalId) {
  const outro = require('./canais').obterCanal(comCanalId);
  console.log(`O número "${canal.nome}" é o mesmo WhatsApp de "${outro?.nome || comCanalId}": desligado.`);
  canaisParados.add(canal.id);
  require('./canais').definirAtivo(canal.id, false);
  whatsappStatus.esquecer(canal.id);
  whatsappStatus.marcarRepetido(canal.id, numero, comCanalId);
  if (sock) {
    if (saveCreds) sock.ev.off('creds.update', saveCreds);
    try {
      await sock.logout();
    } catch (erro) {
      // já estava fechado: o aparelho fica na lista do celular até alguém tirar
    }
  }
  require('./socket-atual').desligarCanal(canal.id);
  const pasta = canal.pasta || 'auth';
  if (pasta !== 'auth') {
    try {
      require('fs').rmSync(pastaDoCanal(canal), { recursive: true, force: true });
    } catch (erro) {
      console.error(`Não consegui apagar a pasta de login de "${canal.nome}":`, erro.message);
    }
  }
}

/** Desliga um número (desativado em Configurações > WhatsApp), sem deslogar o celular */
/**
 * Tira do caminho a pasta de login de uma sessão que o WhatsApp encerrou (código 401): renomeia para
 * "<pasta>-encerrada" (uma só por número; a anterior é apagada). Devolve o caminho novo, ou null se
 * a pasta não tinha sessão (sem creds.json), e aí não há o que guardar.
 */
function guardarSessaoEncerrada(pasta) {
  const fs = require('fs');
  if (!fs.existsSync(require('path').join(pasta, 'creds.json'))) return null;
  const destino = `${pasta}-encerrada`;
  try {
    fs.rmSync(destino, { recursive: true, force: true });
    fs.renameSync(pasta, destino);
    return destino;
  } catch (erro) {
    console.error(`Não consegui guardar a sessão encerrada em ${destino}:`, erro.message);
    return null;
  }
}

function pararBot(canalId) {
  canaisParados.add(canalId);
  require('./socket-atual').desligarCanal(canalId);
  whatsappStatus.esquecer(canalId);
}

module.exports = { iniciarBot, pararBot, tratarMensagemPeloCelular, desligarRepetido, guardarSessaoEncerrada, tratarMensagemRecebida, ehConversaDeCliente, construirVerificadorNumeroPermitido };
