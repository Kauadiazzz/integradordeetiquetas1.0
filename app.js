/*
 * Integrador de Etiquetas e Guias de Remessa
 * ------------------------------------------------------------------
 * Tudo roda localmente no navegador (PDF.js para leitura, pdf-lib para composição).
 *
 * Regras de preservação:
 *  - As páginas originais NUNCA são rasterizadas, reescritas ou reconstruídas.
 *    Cada página é incorporada como Form XObject reaproveitando o próprio fluxo
 *    de conteúdo original (bytes idênticos), com suas fontes, imagens, vetores e
 *    códigos de barras. Só há escala proporcional e reposicionamento.
 *  - A única "remoção" permitida é a das margens externas totalmente brancas,
 *    feita pela caixa de recorte (BBox) do XObject — sempre com folga ao redor do
 *    conteúdo e nunca além da área visível original (CropBox).
 *  - A associação é feita somente pelo número do pedido (000-0000000-0000000).
 *    Qualquer ambiguidade é informada e o pedido não entra no arquivo final.
 *
 * REGRA IMUTÁVEL (definida pelo usuário): etiqueta e guia de remessa só são
 * unificadas quando as informações conferem — o número do pedido precisa ser
 * IDÊNTICO nos dois documentos, todos os 17 dígitos, inclusive os números finais.
 * Nunca se associa por número parcial, aproximado ou pela posição no arquivo.
 * SÓ o Order ID é usado para juntar — o CEP não entra (decisão do usuário). Se a
 * leitura for incerta (ex.: etiqueta em imagem lida por OCR), o pedido fica de fora e
 * é listado como problema. Esta regra não deve ser flexibilizada.
 */
'use strict';

(() => {
  // ═══════════════════════════ Configuração ═══════════════════════════
  const MM = 72 / 25.4; // pontos PDF por milímetro

  const CONFIG = {
    paginaMm: { largura: 100, altura: 150 },
    margemMm: 1.5,            // borda da página → documento
    espacoMm: 1.5,            // etiqueta → guia
    espacoPaginasGuiaMm: 1,   // entre páginas de uma guia com mais de uma página
    folgaMm: 1.5,             // branco preservado ao redor do conteúdo (medido no original)
    escalaMaxima: 1.5,        // ampliação máxima de um documento pequeno
    limiarBranco: 250,        // 0–255: abaixo disso o pixel conta como conteúdo
    legibilidade: {
      textoEtiquetaMinPt: 4,    // mediana do texto da etiqueta após a redução
      textoGuiaMinPt: 4,        // mediana do texto da guia após a redução
      barraMinMm: 0.2,          // barra estreita de código de barras 1D (≈1,6 ponto a 203 dpi)
      moduloQrMinMm: 0.25,      // módulo do QR Code (2 pontos a 203 dpi)
      escalaMinEtiqueta: 0.45,  // usada quando não é possível medir os códigos
      escalaMinGuia: 0.3,       // usada quando a guia não tem texto mensurável
    },
    // Modelo pedido pelo usuário (etiqueta e guia deitadas na mesma folha): mínimos
    // abaixo dos quais o par vai para páginas seguidas em vez de ficar ilegível.
    // No modelo, a etiqueta 4×6" deitada na largura de 100 mm fica com ~0,64 do tamanho
    // original (barras de ~0,1 mm, como no exemplo do usuário). Mínimo: 1 ponto a 300 dpi.
    // Modelo "Etiqueta em destaque": etiqueta em pé, o maior possível, e embaixo uma faixa
    // simples com o ID do pedido (Order ID) em letras grandes, no lugar da guia inteira.
    // A faixa traz o ID do pedido e a declaração de conteúdo (produtos da guia), no estilo
    // da etiqueta da Shopee: CÓDIGO | PRODUTO | Q. Letra da tabela de 7 pt (reduz até 5,5).
    destaque: { rotuloPt: 6.5, idPtMax: 16, tabelaPt: [7, 6.5, 6, 5.5], linhasPorItem: 3, faixaMaxMm: 60 },
    modelo: { barraMinMm: 0.085, moduloQrMinMm: 0.15, textoEtiquetaMinPt: 3, textoGuiaMinPt: 2.5 },
    // A leitura é limitada pelo desenho na thread principal; mais workers não aceleram.
    analise: { escala: 1, maxPixels: 1.4e6, concorrencia: 6, workers: 2 },
    codigos: { pxPorMm: 16, maxPixels: 1.2e7, amostrasPorModelo: 3 },
    // Etiquetas sem texto (imagem): número do pedido e CEP lidos por OCR, localmente.
    ocr: {
      dpi: 300,
      // Etiqueta 4×6" impressa em A4 vira uma imagem ampliada: ~1400×2100 px já é a
      // resolução da própria imagem, e mais que isso só deixa a leitura lenta.
      maxPixels: 3e6,
      // Leitura reforçada (só para quem falhou): resolução maior e várias tentativas.
      reforco: { dpi: 400, maxPixels: 8e6 },
      workers: Math.max(1, Math.min(3, Math.floor(((typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4) / 4))),
      confiancaMin: 60,        // 0–100: abaixo disso a leitura é considerada incerta
      descobertasPorModelo: 6, // leituras completas (lentas) permitidas por modelo de etiqueta
      // Dígitos aprendidos (comparação de forma): semelhança mínima com o dígito escolhido
      // e vantagem mínima sobre o 2º mais parecido; variantes guardadas por dígito.
      glifos: { semelhancaMin: 0.8, margemMin: 0.08, variantes: 3 },
    },
  };

  const PDFJS_VERSAO = '4.10.38';
  const PDFLIB_VERSAO = '1.17.1';
  const FONTES_PDFJS = [
    `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${PDFJS_VERSAO}/`,
    `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSAO}/build/`,
    `https://unpkg.com/pdfjs-dist@${PDFJS_VERSAO}/build/`,
  ];
  const RECURSOS_PDFJS = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSAO}/`;
  const FONTES_PDFLIB = [
    `https://cdnjs.cloudflare.com/ajax/libs/pdf-lib/${PDFLIB_VERSAO}/pdf-lib.min.js`,
    `https://cdn.jsdelivr.net/npm/pdf-lib@${PDFLIB_VERSAO}/dist/pdf-lib.min.js`,
    `https://unpkg.com/pdf-lib@${PDFLIB_VERSAO}/dist/pdf-lib.min.js`,
  ];

  // OCR (Tesseract.js) — carregado só quando alguma etiqueta não tem texto.
  const TESSERACT_VERSAO = '7.0.0';
  const FONTES_TESSERACT = [
    {
      script: `https://cdn.jsdelivr.net/npm/tesseract.js@${TESSERACT_VERSAO}/dist/tesseract.min.js`,
      worker: `https://cdn.jsdelivr.net/npm/tesseract.js@${TESSERACT_VERSAO}/dist/worker.min.js`,
      core: `https://cdn.jsdelivr.net/npm/tesseract.js-core@${TESSERACT_VERSAO}`,
      idioma: 'https://cdn.jsdelivr.net/npm/@tesseract.js-data/eng@1.0.0/4.0.0_best_int',
    },
    {
      script: `https://unpkg.com/tesseract.js@${TESSERACT_VERSAO}/dist/tesseract.min.js`,
      worker: `https://unpkg.com/tesseract.js@${TESSERACT_VERSAO}/dist/worker.min.js`,
      core: `https://unpkg.com/tesseract.js-core@${TESSERACT_VERSAO}`,
      idioma: 'https://unpkg.com/@tesseract.js-data/eng@1.0.0/4.0.0_best_int',
    },
  ];

  const NOMES = { etiquetas: 'Etiquetas de envio', guias: 'Guias de remessa' };

  // ═══════════════════════════ Utilitários ═══════════════════════════
  class ErroArquivo extends Error {}
  class ErroUsuario extends Error {}

  const $ = (sel, raiz = document) => raiz.querySelector(sel);
  const fmtInt = (n) => Number(n).toLocaleString('pt-BR');
  const fmtDec = (n, d = 2) => Number(n).toLocaleString('pt-BR', { minimumFractionDigits: d, maximumFractionDigits: d });
  const plural = (n, um, varios) => `${fmtInt(n)} ${n === 1 ? um : varios}`;

  function fmtTamanho(b) {
    if (b < 1024) return `${b} B`;
    if (b < 1048576) return `${fmtDec(b / 1024, 0)} KB`;
    return `${fmtDec(b / 1048576, 1)} MB`;
  }
  function fmtTempo(s) {
    if (s < 60) return `${Math.max(1, Math.round(s))} s`;
    const m = Math.round(s / 60);
    return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
  }

  // Pausa que não sofre a limitação de timers de abas em segundo plano.
  const canalPausa = new MessageChannel();
  const filaPausa = [];
  canalPausa.port1.onmessage = () => { const r = filaPausa.shift(); if (r) r(); };
  const pausa = () => new Promise((r) => { filaPausa.push(r); canalPausa.port2.postMessage(0); });

  // pdf-lib usa setTimeout(0) para ceder a vez; em aba de fundo isso fica lento.
  // Durante as operações do pdf-lib, setTimeout(0) passa a usar o canal acima.
  async function semLimitacaoDeTimer(fn) {
    const original = window.setTimeout;
    window.setTimeout = function (cb, ms, ...args) {
      if (!ms && typeof cb === 'function') { pausa().then(() => cb(...args)); return 0; }
      return original.call(window, cb, ms, ...args);
    };
    try { return await fn(); } finally { window.setTimeout = original; }
  }

  function fnv1a(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }
  function hashPixels(d) {
    let h = 0x811c9dc5;
    for (let i = 0; i < d.length; i += 13) { h ^= d[i]; h = Math.imul(h, 16777619); }
    return h >>> 0;
  }
  const normalizarRet = (v) => [Math.min(v[0], v[2]), Math.min(v[1], v[3]), Math.max(v[0], v[2]), Math.max(v[1], v[3])];
  function minimo(...v) { let m = null; for (const x of v) if (x != null && (m === null || x < m)) m = x; return m; }

  // ═══════════════════════════ Bibliotecas ═══════════════════════════
  let pdfjs = null;   // módulo PDF.js
  let L = null;       // pdf-lib (global PDFLib)
  const workers = [];
  let proximoWorker = 0;

  function carregarScript(src) {
    return new Promise((ok, falha) => {
      const s = document.createElement('script');
      s.src = src; s.async = true;
      s.onload = () => ok();
      s.onerror = () => { s.remove(); falha(new Error(`Falha ao carregar ${src}`)); };
      document.head.appendChild(s);
    });
  }

  async function carregarBibliotecas() {
    for (const url of FONTES_PDFLIB) {
      try { await carregarScript(url); if (window.PDFLib) break; } catch (_) { /* tenta o próximo */ }
    }
    let base = null;
    for (const b of FONTES_PDFJS) {
      try { pdfjs = await import(`${b}pdf.min.mjs`); base = b; break; } catch (_) { /* tenta o próximo */ }
    }
    if (!window.PDFLib || !pdfjs) throw new Error('bibliotecas indisponíveis');
    L = window.PDFLib;
    pdfjs.GlobalWorkerOptions.workerSrc = `${base}pdf.worker.min.mjs`;
  }

  function obterWorker() {
    for (let i = workers.length - 1; i >= 0; i--) if (workers[i].destroyed) workers.splice(i, 1);
    if (workers.length < Math.max(1, CONFIG.analise.workers)) { const w = new pdfjs.PDFWorker(); workers.push(w); return w; }
    return workers[proximoWorker++ % workers.length];
  }

  function opcoesPdfjs(dados) {
    return {
      data: dados,
      worker: obterWorker(),
      isEvalSupported: false,
      cMapUrl: `${RECURSOS_PDFJS}cmaps/`,
      cMapPacked: true,
      standardFontDataUrl: `${RECURSOS_PDFJS}standard_fonts/`,
      verbosity: 0,
    };
  }

  function temCabecalhoPdf(b) {
    const n = Math.min(b.length - 4, 1024);
    for (let i = 0; i < n; i++) {
      if (b[i] === 0x25 && b[i + 1] === 0x50 && b[i + 2] === 0x44 && b[i + 3] === 0x46 && b[i + 4] === 0x2d) return true;
    }
    return false;
  }

  async function abrirPdfjs(arq) {
    const dados = new Uint8Array(await arq.file.arrayBuffer());
    if (!temCabecalhoPdf(dados)) throw new ErroArquivo('não é um PDF válido');
    const tarefa = pdfjs.getDocument(opcoesPdfjs(dados));
    try {
      return await tarefa.promise;
    } catch (e) {
      try { await tarefa.destroy(); } catch (_) { /* ignora */ }
      if (e && e.name === 'PasswordException') throw new ErroArquivo('PDF protegido por senha');
      if (e && e.name === 'InvalidPDFException') throw new ErroArquivo('PDF inválido ou corrompido');
      throw new ErroArquivo('não foi possível abrir o PDF');
    }
  }

  // ═══════════════════════════ Número do pedido ═══════════════════════════
  const HIFENS = '\\-\\u2010\\u2011\\u2012\\u2013\\u2014\\u2212\\uFE63\\uFF0D';
  // O traço pode vir repetido na leitura da imagem (ex.: "702 — 2140230 —- 6089803",
  // em etiquetas cujo Order ID é impresso com travessões espaçados).
  const RE_PEDIDO = new RegExp(`(?<!\\d)(\\d{3})(?:\\s*[${HIFENS}]){1,3}\\s*(\\d{7})(?:\\s*[${HIFENS}]){1,3}\\s*(\\d{7})(?!\\d)`, 'g');
  const RE_PEDIDO_COMPACTO = new RegExp(`(?<!\\d)(\\d{3})[${HIFENS}]{1,3}(\\d{7})[${HIFENS}]{1,3}(\\d{7})(?!\\d)`, 'g');
  const RE_PEDIDO_NOME = /(?<!\d)(\d{3})[-_ ](\d{7})[-_ ](\d{7})(?!\d)/g;

  function extrairPedidos(texto) {
    const ids = new Set();
    for (const m of texto.matchAll(RE_PEDIDO)) ids.add(`${m[1]}-${m[2]}-${m[3]}`);
    // Também sem espaços: cobre números quebrados em vários trechos de texto no PDF.
    const compacto = texto.replace(/\s+/g, '');
    for (const m of compacto.matchAll(RE_PEDIDO_COMPACTO)) ids.add(`${m[1]}-${m[2]}-${m[3]}`);
    return [...ids];
  }
  function pedidosDoNome(nome) {
    const ids = new Set();
    for (const m of nome.matchAll(RE_PEDIDO_NOME)) ids.add(`${m[1]}-${m[2]}-${m[3]}`);
    return [...ids];
  }

  // CEP (00000-000 ou 00000000), isolado de outros dígitos.
  const RE_CEP = /(?<!\d)(\d{5})-?(\d{3})(?!\d)/g;
  function extrairCeps(texto) {
    const ceps = new Set();
    for (const m of texto.matchAll(RE_CEP)) ceps.add(m[1] + m[2]);
    return [...ceps];
  }
  const fmtCep = (c) => `${c.slice(0, 5)}-${c.slice(5)}`;

  // ═══════════════════════════ Análise das páginas ═══════════════════════════
  function juntarTexto(itens) {
    let s = '';
    for (const it of itens) {
      if (typeof it.str !== 'string') continue;
      s += it.str;
      s += it.hasEOL ? '\n' : ' ';
    }
    return s;
  }

  // Histograma de tamanhos de fonte (pt), ponderado pelo número de caracteres.
  function histogramaFontes(itens) {
    const h = new Map();
    for (const it of itens) {
      if (!it.str) continue;
      const n = it.str.replace(/\s+/g, '').length;
      if (!n) continue;
      const t = it.transform;
      const tam = Math.hypot(t[2], t[3]);
      if (!(tam >= 1 && tam <= 300)) continue;
      const k = Math.round(tam * 4) / 4;
      h.set(k, (h.get(k) || 0) + n);
    }
    return h.size ? h : null;
  }
  function medianaFontes(histogramas) {
    const total = new Map();
    let n = 0;
    for (const h of histogramas) {
      if (!h) continue;
      for (const [k, v] of h) { total.set(k, (total.get(k) || 0) + v); n += v; }
    }
    if (!n) return null;
    const chaves = [...total.keys()].sort((a, b) => a - b);
    let acc = 0;
    for (const k of chaves) { acc += total.get(k); if (acc >= n / 2) return k; }
    return chaves[chaves.length - 1];
  }

  function anotacaoVisivel(a) {
    if (!a || a.subtype === 'Link' || a.subtype === 'Popup') return false;
    const f = a.annotationFlags || 0;
    if (f & 0x2) return false;                          // oculta
    if (!(f & 0x4) && a.subtype !== 'Widget') return false; // não sai na impressão
    return !!a.hasAppearance;
  }

  // Caixa (em pixels) de tudo que não é branco.
  function caixaConteudo(d, w, h, lim) {
    let topo = -1, base = -1, esq = w, dir = -1;
    for (let y = 0; y < h; y++) {
      const o = y * w;
      let x = 0;
      for (; x < w; x++) { const i = (o + x) << 2; if (d[i] < lim || d[i + 1] < lim || d[i + 2] < lim) break; }
      if (x === w) continue;
      if (topo < 0) topo = y;
      base = y;
      if (x < esq) esq = x;
      for (let xx = w - 1; xx > dir; xx--) {
        const i = (o + xx) << 2;
        if (d[i] < lim || d[i + 1] < lim || d[i + 2] < lim) { dir = xx; break; }
      }
    }
    if (topo < 0) return null;
    return { x0: esq, y0: topo, x1: dir + 1, y1: base + 1 };
  }

  function criarPoolCanvas() {
    const livres = [];
    return {
      pegar() { return livres.pop() || document.createElement('canvas'); },
      devolver(c) { livres.push(c); },
      liberar() { for (const c of livres) { c.width = 0; c.height = 0; } livres.length = 0; },
    };
  }

  // Produtos da guia de remessa (tabela "Quantidade | Detalhes do produto | Preço…" da
  // Amazon): quantidade, descrição e SKU de cada item, lidos do TEXTO da própria guia.
  // Devolve null se a tabela não for reconhecida com segurança (aí a guia sai inteira).
  function extrairItensGuia(itensTexto) {
    const ts = itensTexto
      .filter((t) => t.str && t.str.trim() && t.transform && Math.abs(t.transform[1]) < 0.01 && Math.abs(t.transform[2]) < 0.01)
      .map((t) => ({ s: t.str.replace(/\s+/g, ' ').trim(), x: t.transform[4], y: t.transform[5], h: Math.abs(t.transform[3]) || 9 }));
    const achar = (re) => ts.find((t) => re.test(t.s));
    const cab = achar(/^detalhes do produto$/i), cabQ = achar(/^quantidade$/i);
    if (!cab || !cabQ || !(cabQ.x < cab.x) || Math.abs(cabQ.y - cab.y) > 2) return null;
    // Coluna da descrição: do cabeçalho até a próxima coluna à direita (preço).
    const direita = ts.filter((t) => Math.abs(t.y - cab.y) <= 2 && t.x > cab.x + 20).map((t) => t.x);
    const xFim = direita.length ? Math.min(...direita) - 2 : Infinity;
    // Coluna "Quantidade": do cabeçalho dela até o próximo cabeçalho à direita (algumas
    // guias têm também "Quantidade incluída", que não é a quantidade do pedido).
    const cabecalhos = ts.filter((t) => Math.abs(t.y - cab.y) <= 2).map((t) => t.x).sort((a, b) => a - b);
    const xFimQ = Math.min(cab.x, ...cabecalhos.filter((x) => x > cabQ.x + 5)) - 2;
    const qtds = [];
    for (const t of ts.filter((x) => /^\d{1,4}$/.test(x.s) && x.x < xFimQ && x.x >= cabQ.x - 10 && x.y < cab.y - 2).sort((a, b) => b.y - a.y)) {
      if (!qtds.some((q) => Math.abs(q.y - t.y) <= 2)) qtds.push(t);   // uma quantidade por linha
    }
    if (!qtds.length) return null;
    const itens = [];
    for (let k = 0; k < qtds.length; k++) {
      const q = qtds[k], prox = qtds[k + 1] ? qtds[k + 1].y : -Infinity;
      const col = ts.filter((t) => t.x >= cab.x - 2 && t.x < xFim && t.y <= q.y + 1 && t.y > prox + 1);
      // Linhas da coluna (de cima para baixo), juntando pedaços na mesma altura.
      const linhas = [];
      for (const t of col.sort((a, b) => b.y - a.y || a.x - b.x)) {
        const l = linhas.find((x) => Math.abs(x.y - t.y) <= 2);
        if (l) l.partes.push(t); else linhas.push({ y: t.y, partes: [t] });
      }
      const texto = linhas.map((l) => l.partes.sort((a, b) => a.x - b.x).map((t) => t.s).join(' '));
      const iCampo = texto.findIndex((l) => /^(SKU|ASIN|Condição|ID do item)/i.test(l));
      const descricao = (iCampo < 0 ? texto : texto.slice(0, iCampo)).join(' ').replace(/\s+/g, ' ').trim();
      const linhaSku = texto.find((l) => /^SKU\s*:/i.test(l));
      const sku = linhaSku ? linhaSku.replace(/^SKU\s*:\s*/i, '').trim() : '';
      if (!descricao) return null;
      // A guia da Amazon às vezes traz o caractere codificado (ex.: "KitMac&#43;Sapo").
      const decodificar = (s) => s.replace(/&#(\d{1,5});/g, (_, n) => String.fromCharCode(Number(n)))
        .replace(/&#x([0-9a-f]{1,4});/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
        .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
      itens.push({ quantidade: Number(q.s), descricao: decodificar(descricao), sku: decodificar(sku) });
    }
    return itens;
  }

  // Página que só tem texto nas faixas de cabeçalho/rodapé (6% do alto e de baixo) e
  // nenhuma tinta no meio: é a sobra da impressão do navegador quando a guia passa um
  // pouco de uma folha (ex.: Amazon333.pdf, pág. 2 só com data, "Amazon", link e "2/2").
  const FAIXA_NAVEGADOR = 0.06;
  function soCabecalhoRodape(itensTexto, [vx0, vy0, vx1, vy1], dados, w, h) {
    const faixa = (vy1 - vy0) * FAIXA_NAVEGADOR;
    const textos = itensTexto.filter((t) => t.str && t.str.trim() && t.transform);
    if (!textos.length) return false;
    if (textos.some((t) => t.transform[5] > vy0 + faixa && t.transform[5] < vy1 - faixa)) return false;
    const y0 = Math.ceil(h * FAIXA_NAVEGADOR), y1 = Math.floor(h * (1 - FAIXA_NAVEGADOR));
    return y1 > y0 && !caixaConteudo(dados.subarray(y0 * w * 4, y1 * w * 4), w, y1 - y0, CONFIG.limiarBranco);
  }

  // Nome da loja na guia: "Obrigado por comprar com a ShengLong Store no site da Amazon."
  function extrairLoja(texto) {
    const t = String(texto || '').replace(/\s+/g, ' ');
    const m = t.match(/Obrigado por comprar com (?:a |o )?(.{2,80}?) no site da Amazon/i);
    return m ? m[1].trim() : null;
  }
  // Valor único de uma lista/conjunto (ignora vazios); null se houver 0 ou mais de 1.
  function unico(valores) {
    const s = new Set([...(valores || [])].filter(Boolean));
    return s.size === 1 ? [...s][0] : null;
  }
  const lojaDaGuia = (regs) => ((regs || []).find((r) => r && r.loja) || {}).loja || null;
  // Lote = número do arquivo de etiquetas baixado da Amazon (ex.: 179932912995020797.pdf).
  function loteDoArquivo(nome) {
    const m = String(nome || '').replace(/\.pdf$/i, '').match(/\d{10,}/);
    return m ? m[0] : null;
  }

  async function analisarPagina(arq, indice, canvases) {
    const r = {
      arquivo: arq, indice, pedidos: [], vazia: false, erro: null,
      caixa: null, rot: 0, dw: 0, dh: 0, fontes: null, anotacoes: false,
      hashTexto: 0, hashImagem: 0, caixaPx: null, escalaPx: 1, larguraPx: 0, alturaPx: 0,
      folgaInferior: 1, modelo: null, ceps: [], semTexto: false, ocr: null,
    };
    let page = null;
    try {
      page = await arq.doc.getPage(indice + 1);
      r.rot = ((page.rotate % 360) + 360) % 360;
      const [tc, anotacoes] = await Promise.all([
        page.getTextContent(),
        page.getAnnotations({ intent: 'print' }).catch(() => []),
      ]);
      const texto = juntarTexto(tc.items);
      // Guia impressa pelo navegador traz no rodapé o endereço do Seller Central com TODOS
      // os pedidos do lote (…packing-slip?orderIds=701-…;702-…): links não contam.
      const textoIds = juntarTexto(tc.items.filter((t) => !/https?:\/\/|www\.|orderIds=/i.test(t.str || '')));
      r.pedidos = extrairPedidos(textoIds);
      if (arq.tipo === 'guias') {
        // Na guia, vale o número escrito como "ID do pedido: …" quando existe.
        const rotulados = extrairPedidos([...textoIds.matchAll(new RegExp(`ID do pedido\\s*:?\\s*([\\d\\s${HIFENS}]{17,30})`, 'gi'))].map((m) => m[1]).join(' \n '));
        if (rotulados.length) r.pedidos = rotulados;
      }
      r.ceps = extrairCeps(texto);
      r.semTexto = texto.replace(/\s+/g, '').length < 8;   // página-imagem: precisa de OCR
      r.hashTexto = fnv1a(texto.replace(/\s+/g, ' ').trim());
      r.fontes = histogramaFontes(tc.items);
      r.anotacoes = anotacoes.some(anotacaoVisivel);
      if (arq.tipo === 'guias') { r.itens = extrairItensGuia(tc.items); r.loja = extrairLoja(texto); }

      const [vx0, vy0, vx1, vy1] = normalizarRet(page.view);
      const area = Math.max(1, (vx1 - vx0) * (vy1 - vy0));
      let escala = CONFIG.analise.escala;
      if (area * escala * escala > CONFIG.analise.maxPixels) escala = Math.sqrt(CONFIG.analise.maxPixels / area);
      const vp = page.getViewport({ scale: escala });
      const w = Math.max(1, Math.ceil(vp.width));
      const h = Math.max(1, Math.ceil(vp.height));
      const cv = canvases.pegar();
      try {
        cv.width = w; cv.height = h;
        const ctx = cv.getContext('2d', { willReadFrequently: true });
        await page.render({
          canvasContext: ctx, viewport: vp, intent: 'print',
          annotationMode: pdfjs.AnnotationMode.DISABLE,
        }).promise;
        const dados = ctx.getImageData(0, 0, w, h).data;
        const cx = caixaConteudo(dados, w, h, CONFIG.limiarBranco);
        if (!cx) {
          r.vazia = true;
        } else {
          r.hashImagem = hashPixels(dados);
          const x0 = Math.max(0, cx.x0 - 1), y0 = Math.max(0, cx.y0 - 1);
          const x1 = Math.min(w, cx.x1 + 1), y1 = Math.min(h, cx.y1 + 1);
          r.caixaPx = { x0, y0, x1, y1 };
          r.escalaPx = escala; r.larguraPx = w; r.alturaPx = h;
          r.folgaInferior = (h - y1) / h;
          const cantos = [
            vp.convertToPdfPoint(x0, y0), vp.convertToPdfPoint(x1, y0),
            vp.convertToPdfPoint(x0, y1), vp.convertToPdfPoint(x1, y1),
          ];
          const xs = cantos.map((p) => p[0]);
          const ys = cantos.map((p) => p[1]);
          const folga = CONFIG.folgaMm * MM;
          // Folga branca ao redor do conteúdo, limitada à área visível original.
          const l = Math.max(vx0, Math.min(...xs) - folga);
          const b = Math.max(vy0, Math.min(...ys) - folga);
          const rr = Math.min(vx1, Math.max(...xs) + folga);
          const t = Math.min(vy1, Math.max(...ys) + folga);
          r.caixa = { l, b, r: rr, t };
          const bw = rr - l, bh = t - b;
          if (r.rot === 90 || r.rot === 270) { r.dw = bh; r.dh = bw; } else { r.dw = bw; r.dh = bh; }
          // Guia impressa pelo navegador: página que só tem o cabeçalho e o rodapé da
          // impressão (data, título, endereço da página, "2/2") — sobra, sem nada da guia.
          if (arq.tipo === 'guias' && r.rot === 0 && !r.pedidos.length) r.soNavegador = soCabecalhoRodape(tc.items, [vx0, vy0, vx1, vy1], dados, w, h);
          // Folha com várias etiquetas-imagem (ex.: Amazon "4 por folha"): uma por registro.
          if (arq.tipo === 'etiquetas' && r.semTexto) {
            const partes = await dividirEtiquetas(page, vp, dados, w, h, r);
            if (partes) r.partes = partes;
          }
        }
      } finally {
        canvases.devolver(cv);
      }
    } catch (e) {
      r.erro = e && e.message ? String(e.message).slice(0, 160) : 'erro desconhecido';
    } finally {
      try { if (page) page.cleanup(); } catch (_) { /* ignora */ }
    }
    return r;
  }

  // Etiquetas em imagem lado a lado na mesma página (ex.: a opção "4 por folha" da
  // Amazon, uma grade 2 × 2 de etiquetas 4×6 numa A4): cada imagem grande vira um
  // registro próprio, com a sua área de recorte. Nada mais muda — leitura, conferência
  // pelo Order ID e montagem funcionam por registro, como se cada etiqueta viesse sozinha.
  async function dividirEtiquetas(page, vp, dados, w, h, r) {
    const ops = await page.getOperatorList({ intent: 'print', annotationMode: pdfjs.AnnotationMode.DISABLE });
    const O = pdfjs.OPS;
    const mul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
    let ctm = [1, 0, 0, 1, 0, 0];
    const pilha = [];
    const rets = [];
    for (let k = 0; k < ops.fnArray.length; k++) {
      const f = ops.fnArray[k], a = ops.argsArray[k];
      if (f === O.save) pilha.push(ctm);
      else if (f === O.restore) ctm = pilha.pop() || ctm;
      else if (f === O.transform) ctm = mul(ctm, a);
      else if (f === O.paintFormXObjectBegin) { pilha.push(ctm); if (a && a[0]) ctm = mul(ctm, a[0]); }
      else if (f === O.paintFormXObjectEnd) ctm = pilha.pop() || ctm;
      else if (f === O.paintImageXObject || f === O.paintInlineImageXObject || f === O.paintImageMaskXObject) {
        const cantos = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => vp.convertToViewportPoint(ctm[0] * x + ctm[2] * y + ctm[4], ctm[1] * x + ctm[3] * y + ctm[5]));
        const xs = cantos.map((p) => p[0]), ys = cantos.map((p) => p[1]);
        const x0 = Math.max(0, Math.floor(Math.min(...xs))), x1 = Math.min(w, Math.ceil(Math.max(...xs)));
        const y0 = Math.max(0, Math.floor(Math.min(...ys))), y1 = Math.min(h, Math.ceil(Math.max(...ys)));
        if ((x1 - x0) * (y1 - y0) >= 0.1 * w * h) rets.push({ x0, y0, x1, y1 });
      }
    }
    if (rets.length < 2) return null;
    // Imagens sobrepostas não são etiquetas lado a lado: não divide.
    for (let i = 0; i < rets.length; i++) for (let j = i + 1; j < rets.length; j++) {
      const a = rets[i], b = rets[j];
      const ix = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0), iy = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
      if (ix > 4 && iy > 4) return null;
    }
    // Ordem de leitura: de cima para baixo, da esquerda para a direita.
    rets.sort((a, b) => (Math.abs(a.y0 - b.y0) > (a.y1 - a.y0) / 2 ? a.y0 - b.y0 : a.x0 - b.x0));
    const folga = CONFIG.folgaMm * MM;
    const partes = [];
    for (const q of rets) {
      const sw = q.x1 - q.x0, sh = q.y1 - q.y0;
      const sub = new Uint8ClampedArray(sw * sh * 4);
      for (let y = 0; y < sh; y++) sub.set(dados.subarray(((q.y0 + y) * w + q.x0) * 4, ((q.y0 + y) * w + q.x1) * 4), y * sw * 4);
      const cx = caixaConteudo(sub, sw, sh, CONFIG.limiarBranco);
      if (!cx) continue;   // espaço vazio da folha
      const x0 = q.x0 + Math.max(0, cx.x0 - 1), y0 = q.y0 + Math.max(0, cx.y0 - 1);
      const x1 = q.x0 + Math.min(sw, cx.x1 + 1), y1 = q.y0 + Math.min(sh, cx.y1 + 1);
      const pt = (x, y) => vp.convertToPdfPoint(x, y);
      const lim = [pt(q.x0, q.y0), pt(q.x1, q.y1)];
      const cantos = [pt(x0, y0), pt(x1, y0), pt(x0, y1), pt(x1, y1)];
      const xs = cantos.map((p) => p[0]), ys = cantos.map((p) => p[1]);
      const lx = lim.map((p) => p[0]), ly = lim.map((p) => p[1]);
      const caixa = {
        l: Math.max(Math.min(...lx), r.caixa.l, Math.min(...xs) - folga),
        b: Math.max(Math.min(...ly), r.caixa.b, Math.min(...ys) - folga),
        r: Math.min(Math.max(...lx), r.caixa.r, Math.max(...xs) + folga),
        t: Math.min(Math.max(...ly), r.caixa.t, Math.max(...ys) + folga),
      };
      const bw = caixa.r - caixa.l, bh = caixa.t - caixa.b;
      partes.push({
        ...r, partes: undefined, parte: partes.length + 1,
        caixa, caixaPx: { x0, y0, x1, y1 }, folgaInferior: (h - y1) / h, hashImagem: hashPixels(sub),
        dw: r.rot === 90 || r.rot === 270 ? bh : bw, dh: r.rot === 90 || r.rot === 270 ? bw : bh,
      });
    }
    if (partes.length < 2) return null;
    for (const p of partes) p.totalPartes = partes.length;
    return partes;
  }

  async function executarEmPool(itens, n, fn, aoProgredir) {
    let proximo = 0, feitas = 0;
    const trabalhador = async () => {
      while (proximo < itens.length) {
        const i = proximo++;
        await fn(itens[i], i);
        feitas++;
        if (aoProgredir) aoProgredir(feitas);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(n, itens.length)) }, trabalhador));
  }

  // ═══════════════════════════ Medição de códigos de barras ═══════════════════════════
  // A medição usa uma renderização de alta resolução apenas para ANÁLISE (nunca vai
  // para o PDF final). Mede a barra estreita dos códigos 1D e o módulo dos QR Codes.

  function binarizar(d, n) {
    const out = new Uint8Array(n);
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      out[i] = (d[j] * 299 + d[j + 1] * 587 + d[j + 2] * 114) < 128000 ? 1 : 0;
    }
    return out;
  }
  function transpor(bin, w, h) {
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) { const o = y * w; for (let x = 0; x < w; x++) out[x * h + y] = bin[o + x]; }
    return out;
  }
  function corridasLinha(bin, o, w) {
    const ini = [], len = [], cor = [];
    for (let x = 0; x < w;) {
      const c = bin[o + x];
      let e = x + 1;
      while (e < w && bin[o + e] === c) e++;
      ini.push(x); len.push(e - x); cor.push(c);
      x = e;
    }
    return { ini, len, cor };
  }
  function corridasParecidas(a, b, tol) {
    if (a.length !== b.length) return false;
    let soma = 0;
    for (let i = 0; i < a.length; i++) {
      const d = Math.abs(a[i] - b[i]);
      if (d > tol) return false;
      soma += d;
    }
    return soma <= a.length * tol * 0.6;
  }
  function moduloDoSegmento(s, pxmm) {
    const ord = Float64Array.from(s.lens).sort();
    const p10 = ord[Math.floor(ord.length * 0.1)];
    let soma = 0, n = 0;
    for (const v of ord) if (v <= p10 * 1.6) { soma += v; n++; }
    const xp = soma / n;
    let x = xp;
    if ((s.nb - 4) % 3 === 0) { // Code 128: barras = 3·(caracteres) + 4; módulos = 11·caracteres + 13
      const c = (s.nb - 4) / 3;
      const x128 = (s.ex - s.sx) / (11 * c + 13);
      // Barras com só 1–2 pixels na análise (etiqueta-imagem em tamanho real, não ampliada):
      // as corridas sofrem arredondamento de pixel e saem menores que a barra de verdade;
      // aí vale a medida pela largura total do Code 128, que não depende desse arredondamento.
      const quantizado = xp <= 2 && x128 > xp && x128 < xp * 3;
      if (Math.abs(x128 - xp) / xp < 0.3 || quantizado) x = x128;
    }
    const mm = x / pxmm;
    return mm >= 0.06 && mm <= 2 ? mm : null;
  }

  // Códigos 1D: padrão de barras idêntico repetido verticalmente por ≥ 3 mm.
  function detectar1D(bin, w, h, pxmm) {
    const passo = Math.max(1, Math.round(pxmm * 0.25));
    const maxCorrida = pxmm * 2.5, minLarg = pxmm * 6, minAlt = pxmm * 3;
    const tol = Math.max(2, pxmm * 0.15);
    let ativas = [];
    const cadeias = [];
    for (let y = 0; y < h; y += passo) {
      const { ini, len, cor } = corridasLinha(bin, y * w, w);
      const segs = [];
      let a = -1;
      for (let k = 0; k <= ini.length; k++) {
        if (k < ini.length && len[k] <= maxCorrida) { if (a < 0) a = k; continue; }
        if (a >= 0) {
          let i0 = a, i1 = k - 1;
          while (i0 <= i1 && cor[i0] === 0) i0++;
          while (i1 >= i0 && cor[i1] === 0) i1--;
          if (i1 - i0 >= 18) {
            let nb = 0;
            for (let q = i0; q <= i1; q++) nb += cor[q];
            const sx = ini[i0], ex = ini[i1] + len[i1];
            if (nb >= 10 && ex - sx >= minLarg) segs.push({ sx, ex, nb, lens: len.slice(i0, i1 + 1) });
          }
        }
        a = -1;
      }
      const novas = [];
      for (const s of segs) {
        let idx = -1;
        for (let j = 0; j < ativas.length; j++) {
          const u = ativas[j].ult;
          if (u.nb === s.nb && Math.abs(u.sx - s.sx) <= tol && Math.abs(u.ex - s.ex) <= tol && corridasParecidas(u.lens, s.lens, tol)) { idx = j; break; }
        }
        if (idx >= 0) {
          const c = ativas.splice(idx, 1)[0];
          c.ult = s; c.y1 = y; novas.push(c);
        } else {
          const c = { ult: s, y0: y, y1: y };
          cadeias.push(c); novas.push(c);
        }
      }
      for (const c of ativas) if (y - c.y1 <= passo * 2) novas.push(c); // tolera 2 linhas falhas
      ativas = novas;
    }
    let melhor = null;
    for (const c of cadeias) {
      if (c.y1 - c.y0 < minAlt) continue;
      const x = moduloDoSegmento(c.ult, pxmm);
      if (x != null && (melhor === null || x < melhor)) melhor = x;
    }
    return melhor;
  }

  function proporcaoLocalizador(a, b, c, d, e) {
    const m = (a + b + c + d + e) / 7, v = m / 2;
    return Math.abs(a - m) < v && Math.abs(b - m) < v && Math.abs(c - 3 * m) < 3 * v &&
      Math.abs(d - m) < v && Math.abs(e - m) < v;
  }
  function verificarVertical(bin, w, h, x, y, m) {
    const px = (yy) => bin[yy * w + x];
    if (!px(y)) return null;
    let yy = y, c1 = 0, b1 = 0, a1 = 0;
    while (yy >= 0 && px(yy)) { c1++; yy--; }
    while (yy >= 0 && !px(yy)) { b1++; yy--; }
    while (yy >= 0 && px(yy)) { a1++; yy--; }
    yy = y + 1;
    let c2 = 0, d1 = 0, e1 = 0;
    while (yy < h && px(yy)) { c2++; yy++; }
    while (yy < h && !px(yy)) { d1++; yy++; }
    while (yy < h && px(yy)) { e1++; yy++; }
    const c = c1 + c2;
    if (!a1 || !e1 || !proporcaoLocalizador(a1, b1, c, d1, e1)) return null;
    const mv = (a1 + b1 + c + d1 + e1) / 7;
    if (Math.abs(mv - m) / m > 0.4) return null;
    return { cy: y - c1 + 1 + c / 2, m: mv };
  }

  // QR Code: três padrões localizadores 1:1:3:1:1 formando um triângulo retângulo.
  function detectarQR(bin, w, h, pxmm) {
    const passo = Math.max(1, Math.round(pxmm * 0.2));
    const cand = [];
    for (let y = 0; y < h && cand.length < 6000; y += passo) {
      const { ini, len, cor } = corridasLinha(bin, y * w, w);
      for (let k = 0; k + 4 < len.length; k++) {
        if (cor[k] !== 1) continue;
        const tot = len[k] + len[k + 1] + len[k + 2] + len[k + 3] + len[k + 4];
        if (tot < 14) continue;
        if (!proporcaoLocalizador(len[k], len[k + 1], len[k + 2], len[k + 3], len[k + 4])) continue;
        const cx = ini[k + 2] + (len[k + 2] >> 1);
        const v = verificarVertical(bin, w, h, cx, y, tot / 7);
        if (v) cand.push({ x: cx, y: v.cy, m: (tot / 7 + v.m) / 2 });
      }
    }
    const grupos = [];
    for (const c of cand) {
      let g = null;
      for (const q of grupos) if (Math.abs(q.x - c.x) < q.m * 2.5 && Math.abs(q.y - c.y) < q.m * 2.5) { g = q; break; }
      if (g) { g.n++; g.sx += c.x; g.sy += c.y; g.sm += c.m; g.x = g.sx / g.n; g.y = g.sy / g.n; g.m = g.sm / g.n; }
      else grupos.push({ x: c.x, y: c.y, m: c.m, n: 1, sx: c.x, sy: c.y, sm: c.m });
    }
    const fortes = grupos.filter((g) => g.n >= 2).slice(0, 60);
    let melhor = null;
    for (let i = 0; i < fortes.length; i++) {
      for (let j = i + 1; j < fortes.length; j++) {
        for (let k = j + 1; k < fortes.length; k++) {
          const A = fortes[i], B = fortes[j], C = fortes[k];
          const mmin = Math.min(A.m, B.m, C.m), mmax = Math.max(A.m, B.m, C.m);
          if (mmax / mmin > 1.4) continue;
          const mmed = (A.m + B.m + C.m) / 3;
          const d = [Math.hypot(A.x - B.x, A.y - B.y), Math.hypot(A.x - C.x, A.y - C.y), Math.hypot(B.x - C.x, B.y - C.y)]
            .sort((p, q) => p - q);
          if (d[0] < 13 * mmed) continue;
          if ((d[1] - d[0]) / d[1] > 0.12) continue;
          if (Math.abs(d[2] - Math.SQRT2 * d[1]) / d[2] > 0.12) continue;
          const mod = mmed / pxmm;
          if (mod >= 0.08 && mod <= 4 && (melhor === null || mod < melhor)) melhor = mod;
        }
      }
    }
    return melhor;
  }

  // Renderiza só a área de conteúdo da página (na orientação exibida), para ANÁLISE.
  async function renderizarRegiao(r, escalaDesejada, maxPixels) {
    const page = await r.arquivo.doc.getPage(r.indice + 1);
    const cv = document.createElement('canvas');
    try {
      const { x0, y0, x1, y1 } = r.caixaPx;
      const larg = (x1 - x0) / r.escalaPx, alt = (y1 - y0) / r.escalaPx; // pt, já na orientação exibida
      let escala = escalaDesejada;
      if (larg * alt * escala * escala > maxPixels) escala = Math.sqrt(maxPixels / (larg * alt));
      const w = Math.max(1, Math.ceil(larg * escala)), h = Math.max(1, Math.ceil(alt * escala));
      const vp = page.getViewport({ scale: escala, offsetX: -(x0 / r.escalaPx) * escala, offsetY: -(y0 / r.escalaPx) * escala });
      cv.width = w; cv.height = h;
      const ctx = cv.getContext('2d', { willReadFrequently: true });
      await page.render({ canvasContext: ctx, viewport: vp, intent: 'print', annotationMode: pdfjs.AnnotationMode.DISABLE }).promise;
      return { cv, ctx, w, h, escala, liberar() { cv.width = 0; cv.height = 0; } };
    } catch (e) {
      cv.width = 0; cv.height = 0;
      throw e;
    } finally {
      try { page.cleanup(); } catch (_) { /* ignora */ }
    }
  }

  async function medirCodigos(r) {
    const img = await renderizarRegiao(r, CONFIG.codigos.pxPorMm / MM, CONFIG.codigos.maxPixels);
    try {
      const { w, h } = img;
      const bin = binarizar(img.ctx.getImageData(0, 0, w, h).data, w * h);
      const pxmm = img.escala * MM;
      return {
        mod1D: minimo(detectar1D(bin, w, h, pxmm), detectar1D(transpor(bin, w, h), h, w, pxmm)),
        modQR: detectarQR(bin, w, h, pxmm),
      };
    } finally {
      img.liberar();
    }
  }

  function chaveModelo(r) {
    const k = 5 * MM;
    return `${r.rot}|${Math.round(r.larguraPx / r.escalaPx)}x${Math.round(r.alturaPx / r.escalaPx)}|${Math.round(r.dw / k)}x${Math.round(r.dh / k)}`;
  }

  // Mede algumas etiquetas de cada modelo (mesmo tamanho de página e de conteúdo).
  async function medirModelos(arqE, aoProgredir) {
    const modelos = new Map();
    for (const a of arqE) {
      for (const r of a.registros) {
        if (!r || r.erro || r.vazia) continue;
        r.modelo = chaveModelo(r);
        let m = modelos.get(r.modelo);
        if (!m) { m = { regs: [], codigos: { mod1D: null, modQR: null, amostras: 0 } }; modelos.set(r.modelo, m); }
        m.regs.push(r);
      }
    }
    const tarefas = [];
    for (const m of modelos.values()) {
      const n = m.regs.length;
      const idx = [...new Set([0, Math.floor(n / 2), n - 1])].slice(0, CONFIG.codigos.amostrasPorModelo);
      for (const i of idx) tarefas.push([m, m.regs[i]]);
    }
    let feitas = 0;
    for (const [m, r] of tarefas) {
      try {
        const res = await medirCodigos(r);
        m.codigos.amostras++;
        m.codigos.mod1D = minimo(m.codigos.mod1D, res.mod1D);
        m.codigos.modQR = minimo(m.codigos.modQR, res.modQR);
      } catch (e) {
        console.warn('Não foi possível medir os códigos de uma etiqueta:', e);
      }
      aoProgredir(++feitas / tarefas.length);
    }
    return modelos;
  }

  // ═══════════════════════════ OCR das etiquetas em imagem ═══════════════════════════
  // Algumas etiquetas (ex.: "Print Documents" da Amazon) são uma imagem, sem texto.
  // O número do pedido e o CEP são lidos localmente, no navegador:
  //  1. na 1ª etiqueta de cada modelo, uma leitura completa por OCR (Tesseract.js)
  //     localiza as linhas do número do pedido e dos CEPs (~2 s, uma vez por modelo);
  //  2. cada leitura conferida (número idêntico ao de uma guia e mesmo CEP) ensina a
  //     forma dos dígitos daquela fonte;
  //  3. as etiquetas seguintes são lidas comparando a forma dos dígitos (~0,03 s por
  //     etiqueta); o OCR da linha só entra quando algum dígito fica em dúvida.
  // Só vale um número com o formato completo e leitura inequívoca; a conferência final
  // é a igualdade EXATA com o número e o CEP da guia de remessa (REGRA IMUTÁVEL).

  let tesseractCarregado = null;
  function carregarTesseract() {
    if (!tesseractCarregado) {
      tesseractCarregado = (async () => {
        for (const f of FONTES_TESSERACT) {
          try { await carregarScript(f.script); if (window.Tesseract) return f; } catch (_) { /* tenta o próximo */ }
        }
        throw new Error('leitor de imagem (OCR) indisponível');
      })();
      tesseractCarregado.catch(() => { tesseractCarregado = null; });
    }
    return tesseractCarregado;
  }

  const estatOcr = { espera: 0, execucao: 0, chamadas: 0 };   // só para medir desempenho

  async function criarPoolOcr(n) {
    const fonte = await carregarTesseract();
    const opcoes = { workerPath: fonte.worker, corePath: fonte.core, langPath: fonte.idioma, logger: () => {}, errorHandler: () => {} };
    const criados = await Promise.allSettled(Array.from({ length: n }, () => window.Tesseract.createWorker('eng', 1, opcoes)));
    const ativos = criados.filter((x) => x.status === 'fulfilled').map((x) => ({ w: x.value, params: '' }));
    if (!ativos.length) throw new Error('não foi possível iniciar o leitor de imagem (OCR)');
    const livres = [...ativos], espera = [];
    const pegar = () => (livres.length ? Promise.resolve(livres.pop()) : new Promise((ok) => espera.push(ok)));
    const devolver = (x) => { const ok = espera.shift(); if (ok) ok(x); else livres.push(x); };
    return {
      async ler(imagem, psm, blocos) {
        const tEspera = performance.now();
        const x = await pegar();
        const tIni = performance.now();
        estatOcr.espera += tIni - tEspera;
        try {
          if (x.params !== String(psm)) {
            await x.w.setParameters({ tessedit_pageseg_mode: String(psm), tessedit_do_invert: '0', user_defined_dpi: String(CONFIG.ocr.dpi) });
            x.params = String(psm);
          }
          const r = await x.w.recognize(imagem, {}, blocos ? { text: true, blocks: true } : { text: true });
          return r.data;
        } finally {
          estatOcr.execucao += performance.now() - tIni;
          estatOcr.chamadas++;
          devolver(x);
        }
      },
      encerrar: () => Promise.allSettled(ativos.map((x) => x.w.terminate())),
    };
  }

  // Linhas (y) que têm tinta dentro da coluna [xa, xb) e da janela [ya, yb) — lê só esse trecho.
  function linhasComTinta(img, xa, xb, ya, yb) {
    const chave = `${xa}:${xb}:${ya}:${yb}`;
    if (img.cacheLinhas && img.cacheLinhas.has(chave)) return img.cacheLinhas.get(chave);
    const w = xb - xa, h = yb - ya;
    const d = img.ctx.getImageData(xa, ya, w, h).data;
    const tinta = new Uint8Array(h);
    for (let y = 0; y < h; y++) {
      for (let i = y * w * 4, fim = i + w * 4; i < fim; i += 4) {
        if (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114 < 128000) { tinta[y] = 1; break; }
      }
    }
    (img.cacheLinhas || (img.cacheLinhas = new Map())).set(chave, tinta);
    return tinta;
  }

  // Faixas horizontais com tinta (linhas de texto) dentro da coluna [xa, xb) e da janela
  // [ya, yb). Linhas cortadas pela borda da janela são descartadas (altura incompleta).
  function faixasDeTexto(img, xa, xb, juntarAte, ya, yb) {
    const tinta = linhasComTinta(img, xa, xb, ya, yb);
    const faixas = [];
    const guardar = (a, b) => { if ((a > 0 || ya === 0) && (b < tinta.length - 1 || yb === img.h)) faixas.push([a + ya, b + ya]); };
    let ini = -1, ultimo = -1;
    for (let y = 0; y < tinta.length; y++) {
      if (!tinta[y]) continue;
      if (ini < 0) ini = y;
      else if (y - ultimo - 1 > juntarAte) { guardar(ini, ultimo); ini = y; }
      ultimo = y;
    }
    if (ini >= 0) guardar(ini, ultimo);
    return faixas;
  }

  // Recorte de uma linha para o OCR, com margem branca; texto grande é reduzido
  // para ~36 px de altura (o OCR normaliza a altura de qualquer forma e fica mais rápido).
  async function recortarLinha(img, x0, y0, x1, y1, alturaTexto, alturaAlvo) {
    const k = alturaAlvo ? alturaAlvo / alturaTexto : alturaTexto > 44 ? 36 / alturaTexto : 1;
    const m = 8;
    const w = Math.max(1, Math.round((x1 - x0) * k)), h = Math.max(1, Math.round((y1 - y0) * k));
    const c = document.createElement('canvas');
    c.width = w + 2 * m; c.height = h + 2 * m;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img.cv, x0, y0, x1 - x0, y1 - y0, m, m, w, h);
    try {
      return await new Promise((ok, falha) => c.toBlob((b) => (b ? ok(b) : falha(new Error('recorte vazio'))), 'image/png'));
    } finally {
      c.width = 0; c.height = 0;
    }
  }

  // Interpreta o texto lido: número do pedido (formato completo) ou CEP.
  function interpretarOcr(texto, tipo) {
    const t = String(texto || '');
    if (tipo === 'id') {
      const ids = extrairPedidos(t);
      return ids.length === 1 ? ids[0] : null;
    }
    const ceps = extrairCeps(t);
    return ceps.length === 1 ? ceps[0] : null;
  }

  // Linhas candidatas de um campo perto da posição aprendida no modelo (a altura varia
  // conforme o endereço): as 3 mais próximas, com altura compatível. Só examina uma
  // janela vertical em volta da posição (o endereço desloca o campo poucas linhas).
  function faixasDoCampo(img, pos, tipo) {
    const pad = Math.max(4, Math.round(pos.h * 0.3));
    const xa = Math.max(0, Math.floor(pos.x0 - pad));
    // Folga à direita: a largura do número varia com os dígitos (o "1" é mais estreito),
    // e a posição aprendida vem de outra etiqueta — sem folga, o último dígito é cortado.
    const xb = Math.min(img.w, Math.ceil(pos.x1 + pad + pos.h * (tipo === 'cep' ? 2.5 : 1.5)));
    if (xb - xa < 8) return [];
    const raio = Math.max(8 * pos.h, img.h * 0.15);
    const ya = Math.max(0, Math.floor(pos.yc - raio)), yb = Math.min(img.h, Math.ceil(pos.yc + raio));
    return faixasDeTexto(img, xa, xb, Math.max(2, Math.round(pos.h * 0.15)), ya, yb)
      .filter(([a, b]) => { const hh = b - a + 1; return hh >= pos.h * 0.6 && hh <= pos.h * 1.8; })
      .sort((p, q) => Math.abs((p[0] + p[1]) / 2 - pos.yc) - Math.abs((q[0] + q[1]) / 2 - pos.yc))
      .slice(0, 3)
      .map(([a, b]) => ({ a, b, xa, xb }));
  }

  // Lê um campo por OCR, linha a linha, até achar um valor no formato esperado.
  // naGuia (opcional): leitura com confiança baixa também vale quando o número é IDÊNTICO
  // ao Order ID de uma guia (todos os 17 dígitos) — mesma regra da leitura completa.
  async function lerCampo(pool, img, pos, tipo, naGuia) {
    const faixas = faixasDoCampo(img, pos, tipo);
    const padY = Math.max(3, Math.round(pos.h * 0.12));
    for (const f of faixas) {
      const corte = await recortarLinha(img, f.xa, Math.max(0, f.a - padY), f.xb, Math.min(img.h, f.b + padY + 1), f.b - f.a + 1);
      const d = await pool.ler(corte, 7, false);
      const valor = interpretarOcr(d.text, tipo);
      if (img.passos) img.passos.push(`${Math.round(performance.now() - img.t0)}ms ${tipo} [${f.a}-${f.b}] "${String(d.text).trim()}" ${Math.round(d.confidence)}`);
      if (valor && (d.confidence >= CONFIG.ocr.confiancaMin || (naGuia && naGuia(valor)))) return { valor, conf: d.confidence, faixa: f };
    }
    if (img.passos && !faixas.length) img.passos.push(`${tipo}: nenhuma faixa perto de y=${Math.round(pos.yc)} (h=${Math.round(pos.h)})`);
    return null;
  }

  // ── Dígitos aprendidos ──
  // As etiquetas de um mesmo modelo usam a mesma fonte. Os dígitos de uma leitura
  // conferida (número idêntico ao de uma guia e mesmo CEP) viram referência, e as
  // etiquetas seguintes são lidas comparando a forma de cada dígito: mais rápido e
  // mais seguro que o OCR genérico, que nessa fonte chega a confundir "7" com "1".
  const GRADE = { w: 10, h: 16 };

  // Reduz o dígito (caixa justa) a uma grade fixa com a média de tinta (0–1) de cada célula.
  function normalizarGlifo(tinta, w, x0, y0, gw, gh) {
    const v = new Float32Array(GRADE.w * GRADE.h);
    for (let j = 0; j < GRADE.h; j++) {
      const ya = Math.floor((j * gh) / GRADE.h), yb = Math.max(ya + 1, Math.floor(((j + 1) * gh) / GRADE.h));
      for (let i = 0; i < GRADE.w; i++) {
        const xa = Math.floor((i * gw) / GRADE.w), xb = Math.max(xa + 1, Math.floor(((i + 1) * gw) / GRADE.w));
        let s = 0;
        for (let y = ya; y < yb; y++) for (let x = xa; x < xb; x++) s += tinta[(y0 + y) * w + x0 + x];
        v[j * GRADE.w + i] = s / ((yb - ya) * (xb - xa) * 255);
      }
    }
    return v;
  }

  // Separa os caracteres de uma linha: cada um é uma sequência de colunas com tinta.
  function segmentarLinha(img, f) {
    const w = f.xb - f.xa, h = f.b - f.a + 1;
    if (w < 20 || h < 6) return null;
    const d = img.ctx.getImageData(f.xa, f.a, w, h).data;
    const tinta = new Uint8Array(w * h), col = new Uint16Array(w);
    for (let p = 0; p < w * h; p++) {
      const t = 255 - Math.round((d[p * 4] * 299 + d[p * 4 + 1] * 587 + d[p * 4 + 2] * 114) / 1000);
      tinta[p] = t;
      if (t > 127) col[p % w]++;
    }
    const cs = [];
    for (let x = 0, ini = -1; x <= w; x++) {
      const tem = x < w && col[x] > 0;
      if (tem && ini < 0) ini = x;
      else if (!tem && ini >= 0) {
        let y0 = -1, y1 = -1;
        for (let y = 0; y < h; y++) {
          for (let xx = ini; xx < x; xx++) if (tinta[y * w + xx] > 127) { if (y0 < 0) y0 = y; y1 = y; break; }
        }
        cs.push({ x0: ini, x1: x - 1, y0, y1, gw: x - ini, gh: y1 - y0 + 1 });
        ini = -1;
      }
    }
    return { tinta, w, cs };
  }

  const glifoDe = (seg, c) => ({ w: c.gw, h: c.gh, v: normalizarGlifo(seg.tinta, seg.w, c.x0, c.y0, c.gw, c.gh) });

  // Hífen: baixo e no meio da altura dos dígitos vizinhos.
  const ehHifen = (c, alt, topo, base) => {
    const meio = (c.y0 + c.y1) / 2;
    return c.gh <= alt * 0.35 && meio >= topo + alt * 0.3 && meio <= base - alt * 0.3;
  };

  // Os 17 dígitos do número do pedido (padrão 000-0000000-0000000 no fim da linha), ou null.
  function glifosDoPedido(img, f) {
    const seg = segmentarLinha(img, f);
    if (!seg || seg.cs.length < 19) return null;
    const cs = seg.cs.slice(-19);
    const alt = Math.max(...cs.map((c) => c.gh));
    const topo = Math.min(...cs.map((c) => c.y0)), base = Math.max(...cs.map((c) => c.y1));
    const out = [];
    for (let k = 0; k < 19; k++) {
      const c = cs[k];
      if (k === 3 || k === 11) { if (!ehHifen(c, alt, topo, base)) return null; continue; }
      if (c.gh < alt * 0.85) return null;
      out.push(glifoDe(seg, c));
    }
    return out;
  }

  // Palavras da linha com cara de CEP (8 dígitos, ou 00000-000), já como dígitos.
  // As palavras são separadas por espaços maiores que ~1/3 da altura das letras.
  function glifosDeCep(img, f) {
    const seg = segmentarLinha(img, f);
    if (!seg || seg.cs.length < 8) return [];
    const alt = Math.max(...seg.cs.map((c) => c.gh));
    const palavras = [];
    let atual = [];
    for (const c of seg.cs) {
      if (atual.length && c.x0 - atual[atual.length - 1].x1 - 1 > alt * 0.33) { palavras.push(atual); atual = []; }
      atual.push(c);
    }
    if (atual.length) palavras.push(atual);
    const out = [];
    for (const p of palavras) {
      const topo = Math.min(...p.map((c) => c.y0)), base = Math.max(...p.map((c) => c.y1));
      const altP = base - topo + 1;
      const digitos = p.length === 9 && ehHifen(p[5], altP, topo, base) ? [...p.slice(0, 5), ...p.slice(6)] : p;
      if (digitos.length === 8 && digitos.every((c) => c.gh >= altP * 0.85)) out.push(digitos.map((c) => glifoDe(seg, c)));
    }
    return out;
  }

  // Semelhança de forma (0–1) entre dois dígitos de tamanho compatível.
  function semelhanca(g, t) {
    if (Math.abs(g.w - t.w) > Math.max(2, t.w * 0.2) || Math.abs(g.h - t.h) > Math.max(2, t.h * 0.1)) return 0;
    let mn = 0, mx = 0;
    for (let i = 0; i < g.v.length; i++) {
      const a = g.v[i], b = t.v[i];
      if (a < b) { mn += a; mx += b; } else { mn += b; mx += a; }
    }
    return mx ? mn / mx : 0;
  }

  // Lê os dígitos pelas formas aprendidas. "digitos" só vem quando cada dígito é
  // inequívoco; "provavel" é o dígito mais parecido em cada posição (todos com
  // semelhança mínima) e "notas" guarda a semelhança de cada dígito em cada posição,
  // para a conferência contra os números das guias (ver lerPorDicionario).
  function lerPorGlifos(glifos, ref) {
    const lim = CONFIG.ocr.glifos;
    let digitos = '', provavel = '', pior = 1, margem = 1, duvida = null;
    const notas = [];
    for (let k = 0; k < glifos.length; k++) {
      let d1 = null, s1 = 0, s2 = 0;
      const nota = {};
      for (const dig in ref) {
        let s = 0;
        for (const t of ref[dig]) { const x = semelhanca(glifos[k], t); if (x > s) s = x; }
        nota[dig] = s;
        if (s > s1) { s2 = s1; s1 = s; d1 = dig; } else if (s > s2) s2 = s;
      }
      notas.push(nota);
      if (!d1 || s1 < lim.semelhancaMin) return { digitos: null, provavel: null, k, s1, s2 };
      provavel += d1;
      pior = Math.min(pior, s1);
      margem = Math.min(margem, s1 - s2);
      if (s1 - s2 < lim.margemMin && !duvida) duvida = { k, s1, s2 };
    }
    if (duvida) return { digitos: null, provavel, notas, pior, ...duvida };
    return { digitos: provavel, provavel, notas, pior, margem };
  }

  // Leitura conferida contra os números das guias: o dígito mais parecido em cada
  // posição forma um número que existe numa guia, e nenhum OUTRO número de guia é
  // plausível (dígitos com forma quase tão parecida nas posições em que diferem).
  // Cada dígito ainda precisa ter forma parecida (≥ semelhancaMin) com o aprendido.
  function lerPorDicionario(lido, pedidos) {
    if (!lido || !lido.provavel || !lido.notas) return null;
    const id = formatarPedido(lido.provavel);
    if (!pedidos.has(id)) return null;
    const a = lido.provavel, folga = CONFIG.ocr.glifos.margemMin;
    for (const outro of pedidos.keys()) {
      if (outro === id) continue;
      const b = outro.replace(/\D/g, '');
      if (b.length !== a.length) continue;
      let dif = 0, plausivel = true;
      for (let k = 0; k < a.length && plausivel; k++) {
        if (a[k] === b[k]) continue;
        if (++dif > 3) { plausivel = false; break; }
        const n = lido.notas[k];
        // Dígito ainda sem forma aprendida: não dá para descartar, conta como plausível.
        if (b[k] in n && n[b[k]] < n[a[k]] - folga) plausivel = false;
      }
      if (plausivel) return null;
    }
    return id;
  }

  const formatarPedido = (d) => `${d.slice(0, 3)}-${d.slice(3, 10)}-${d.slice(10)}`;

  // Guarda os dígitos de uma leitura conferida (algumas variantes de cada dígito).
  function aprenderDigitos(ref, glifos, digitos) {
    if (!glifos || glifos.length !== digitos.length) return;
    // Forma quase idêntica à de outro dígito: leitura suspeita, não aprende nada dela.
    for (let k = 0; k < digitos.length; k++) {
      for (const dig in ref) {
        if (dig !== digitos[k] && ref[dig].some((t) => semelhanca(glifos[k], t) >= 0.9)) return;
      }
    }
    for (let k = 0; k < digitos.length; k++) {
      const lista = ref[digitos[k]] || (ref[digitos[k]] = []);
      // Variantes contadas POR TAMANHO: etiquetas de tamanhos diferentes no mesmo modelo
      // (ex.: lote "4 por folha" junto com lotes A4) não podem ocupar as vagas umas das
      // outras — senão as etiquetas do outro tamanho caem no OCR genérico, que troca 7 por 1.
      const g = glifos[k];
      const mesmoTamanho = lista.filter((t) => Math.abs(g.w - t.w) <= Math.max(2, t.w * 0.2) && Math.abs(g.h - t.h) <= Math.max(2, t.h * 0.1));
      if (mesmoTamanho.length < CONFIG.ocr.glifos.variantes && !lista.some((t) => semelhanca(g, t) > 0.97)) lista.push(g);
    }
  }

  // Referências para uma linha de CEP: as aprendidas nela e as do número do pedido
  // (a comparação só aceita dígitos de tamanho compatível).
  function referenciasCep(pos, m) {
    const ref = {};
    for (const fonte of [pos.ref, m.glifos]) {
      if (fonte) for (const d in fonte) (ref[d] || (ref[d] = [])).push(...fonte[d]);
    }
    return ref;
  }

  // Leitura completa: devolve o número do pedido, os CEPs e as posições para o modelo.
  async function descobrirCampos(pool, img, psm = 3) {
    const png = await new Promise((ok, falha) => img.cv.toBlob((b) => (b ? ok(b) : falha(new Error('imagem vazia'))), 'image/png'));
    const d = await pool.ler(png, psm, true);
    const ids = new Map(), ceps = [], posCep = [];
    let posId = null;
    for (const b of d.blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) {
      const todas = l.words || [];
      if (!todas.length) continue;
      const palavras = todas.filter((w) => w.confidence >= 40);
      const x0 = Math.min(...(palavras.length ? palavras : todas).map((w) => w.bbox.x0));
      for (const id of extrairPedidos(l.text)) {
        // Mantém o número mesmo com confiança baixa: ele serve para conferir releituras.
        const ws = todas.filter((w) => /\d{3}/.test(w.text));
        if (!ws.length) continue;
        const conf = Math.min(...ws.map((w) => w.confidence));
        const y0 = Math.min(...ws.map((w) => w.bbox.y0)), y1 = Math.max(...ws.map((w) => w.bbox.y1));
        const pos = { x0, x1: Math.max(...ws.map((w) => w.bbox.x1)), yc: (y0 + y1) / 2, h: y1 - y0 };
        const ant = ids.get(id);
        if (!ant || conf > ant.conf) ids.set(id, { conf, pos });
        if (conf >= CONFIG.ocr.confiancaMin && !posId) posId = pos;
      }
      for (const w of palavras) {
        const m = /^\D{0,3}(\d{5})-?(\d{3})\D{0,3}$/.exec(w.text);
        if (!m || w.confidence < CONFIG.ocr.confiancaMin) continue;
        ceps.push(m[1] + m[2]);
        posCep.push({ x0, x1: w.bbox.x1, yc: (w.bbox.y0 + w.bbox.y1) / 2, h: w.bbox.y1 - w.bbox.y0, acertos: 0, cep: m[1] + m[2] });
      }
    }
    return { ids, ceps, posId, posCep };
  }

  const posicaoParecida = (a, b) => Math.abs(a.yc - b.yc) < a.h * 0.6 && Math.abs(a.x0 - b.x0) < a.h;

  async function lerEtiquetaPorOcr(pool, r, m, cepsPorPedido) {
    const t0 = performance.now();
    const img = await renderizarRegiao(r, CONFIG.ocr.dpi / 72, CONFIG.ocr.maxPixels);
    try {
      const depurar = Array.isArray(CONFIG.ocr.depuracao);
      const res = { id: null, conf: null, ceps: [], cepEsperado: m.posCep.length > 0, motivo: null, idsVistos: [], passos: depurar ? [] : null };
      img.passos = res.passos;
      img.t0 = t0;
      if (res.passos) res.passos.push(`render ${Math.round(performance.now() - t0)}ms ${img.w}x${img.h}`);
      const anteriores = (r.ocr && r.ocr.idsVistos) || [];   // leituras de uma tentativa anterior

      // 1) Número do pedido, nas posições já conhecidas do modelo:
      //    a) pelos dígitos aprendidos (sem OCR) — só vale se o número existir numa guia;
      //    b) senão, por OCR da linha.
      let glifosId = null, semGuia = null, porDicionario = null;
      if (m.glifos) {
        busca: for (const pos of m.posId) {
          for (const f of faixasDoCampo(img, pos, 'id')) {
            const gl = glifosDoPedido(img, f);
            const lido = gl && lerPorGlifos(gl, m.glifos);
            if (res.passos) {
              res.passos.push(`${Math.round(performance.now() - t0)}ms glifos [${f.a}-${f.b}] ${!gl ? 'sem padrão' : lido.digitos ? `${lido.digitos} pior=${lido.pior.toFixed(2)} margem=${lido.margem.toFixed(2)}` : `dígito ${lido.k + 1} incerto (${lido.s1.toFixed(2)}/${lido.s2.toFixed(2)}) provável=${lido.provavel || '—'}`}`);
            }
            if (!lido) continue;
            if (lido.digitos) {
              const id = formatarPedido(lido.digitos);
              if (cepsPorPedido.has(id)) {
                res.id = id; res.conf = Math.round(lido.pior * 100); res.porGlifos = true; glifosId = gl;
                break busca;
              }
              if (!semGuia) semGuia = { id, conf: Math.round(lido.pior * 100), gl };
            } else if (!porDicionario) {
              const id = lerPorDicionario(lido, cepsPorPedido);
              if (id) porDicionario = { id, conf: Math.round(lido.pior * 100), gl };
            }
          }
        }
        if (!res.id && porDicionario) {
          if (semGuia && semGuia.id !== porDicionario.id) {
            res.motivo = `Leituras diferentes do número do pedido nesta etiqueta em imagem (${semGuia.id} / ${porDicionario.id}) — confira.`;
            res.idsVistos = [semGuia.id, porDicionario.id, ...anteriores];
            return res;
          }
          res.id = porDicionario.id; res.conf = porDicionario.conf; res.porDicionario = true; glifosId = porDicionario.gl;
          semGuia = null;
        }
      }
      if (!res.id) {
        for (const pos of m.posId) {
          const v = await lerCampo(pool, img, pos, 'id', (id) => cepsPorPedido.has(id));
          if (v) { res.id = v.valor; res.conf = v.conf; glifosId = glifosDoPedido(img, v.faixa); break; }
        }
        // Os dígitos aprendidos leram um número sem guia: o OCR precisa concordar.
        // Leituras diferentes = dúvida (pode ser a etiqueta de um pedido sem guia) — exceto
        // quando o OCR só diverge em dígitos que ainda não têm referência (os dígitos
        // aprendidos não conhecem aquele dígito): aí vale o OCR, e o dígito é aprendido.
        if (semGuia) {
          const a = semGuia.id.replace(/\D/g, ''), b = res.id ? res.id.replace(/\D/g, '') : '';
          const soDesconhecidos = !!b && [...a].every((d, k) => d === b[k] || !m.glifos[b[k]]);
          if (res.id && res.id !== semGuia.id && !soDesconhecidos) {
            res.motivo = `Leituras diferentes do número do pedido nesta etiqueta em imagem (${semGuia.id} / ${res.id}) — confira.`;
            res.id = null;
            res.idsVistos = [semGuia.id, ...anteriores];
            return res;
          }
          if (!res.id || res.id === semGuia.id) { res.id = semGuia.id; res.conf = semGuia.conf; res.porGlifos = true; glifosId = semGuia.gl; }
        }
      }
      // Uma releitura só vale se não contradisser o que já foi lido antes nesta etiqueta.
      if (res.id && anteriores.length && !anteriores.includes(res.id)) {
        res.motivo = `Leituras diferentes do número do pedido nesta etiqueta em imagem (${[res.id, ...anteriores].join(' / ')}) — confira.`;
        res.id = null;
        res.porGlifos = false;
        res.idsVistos = [...anteriores];
        return res;
      }
      // 2) Leitura completa (1ª etiqueta do modelo ou layout diferente), com limite por modelo.
      //    O número só é aceito se a leitura da linha, feita em separado, confirmar.
      let desc = null;
      if (!res.id && m.descobertas < m.limiteDescobertas) {
        m.descobertas++;
        desc = await descobrirCampos(pool, img);
        res.idsVistos = [...desc.ids.keys()];
        if (res.passos) res.passos.push(`descoberta: ids=${[...desc.ids].map(([k, v]) => `${k}:${Math.round(v.conf)}`).join(',') || '—'} ceps=${desc.ceps.join(',') || '—'}`);
        for (const p of desc.posCep) if (!m.posCep.some((q) => posicaoParecida(q, p))) m.posCep.push(p);
        res.cepEsperado = m.posCep.length > 0;
        const confiaveis = [...desc.ids].filter(([, v]) => v.conf >= CONFIG.ocr.confiancaMin).map(([k]) => k);
        // Número lido com confiança baixa só vale se for IDÊNTICO ao Order ID de uma guia
        // (todos os 17 dígitos) e for o único número de guia lido nesta etiqueta.
        const aceitar = (id) => {
          const v = desc.ids.get(id);
          res.id = id; res.conf = Math.round(v.conf); res.porDescoberta = true;
          const f = faixasDoCampo(img, v.pos, 'id')[0];
          glifosId = f ? glifosDoPedido(img, f) : null;
          if (glifosId && !m.posId.some((p) => posicaoParecida(p, v.pos))) m.posId.push(v.pos);
        };
        const comGuia = [...desc.ids.keys()].filter((id) => cepsPorPedido.has(id));
        const conferidos = comGuia;
        if (desc.ids.size > 1) {
          if (comGuia.length === 1) aceitar(comGuia[0]);
          else res.ids = [...desc.ids.keys()];
        } else if (confiaveis.length === 1 && desc.posId) {
          const lido = confiaveis[0];
          const confirmacao = await lerCampo(pool, img, desc.posId, 'id');
          if (confirmacao && confirmacao.valor === lido) {
            res.id = lido;
            res.conf = Math.min(confirmacao.conf, desc.ids.get(lido).conf);
            glifosId = glifosDoPedido(img, confirmacao.faixa);
            if (!m.posId.some((p) => posicaoParecida(p, desc.posId))) m.posId.push(desc.posId);
          } else if (conferidos.length === 1) {
            aceitar(lido);
          } else {
            res.motivo = `Leitura incerta do número do pedido nesta etiqueta em imagem (${[lido, confirmacao && confirmacao.valor].filter(Boolean).join(' / ')}) — confira.`;
          }
        } else if (desc.ids.size === 1) {
          if (conferidos.length === 1) aceitar(conferidos[0]);
          else res.motivo = `Leitura incerta do número do pedido nesta etiqueta em imagem (${[...desc.ids.keys()][0]}?) — confira.`;
        }
      }

      // 3) Sem CEP: a junção usa SOMENTE o Order ID (regra do usuário). Leitura cujo
      //    número é idêntico ao de uma guia ensina a forma dos dígitos para as próximas.
      res.ceps = [];
      res.cepEsperado = false;
      if (res.id && glifosId && cepsPorPedido.has(res.id)) aprenderDigitos(m.glifos || (m.glifos = {}), glifosId, res.id.replace(/\D/g, ''));
      return res;
    } finally {
      img.liberar();
    }
  }

  // Estimativa (pela 1ª página de cada arquivo) de quantas etiquetas são imagem.
  async function estimarPaginasOcr(arqs) {
    let n = 0;
    for (const a of arqs) {
      try {
        const p = await a.doc.getPage(1);
        const tc = await p.getTextContent();
        p.cleanup();
        if (juntarTexto(tc.items).replace(/\s+/g, '').length < 8) n += a.paginas;
      } catch (_) { /* ignora */ }
    }
    return n;
  }

  // LEITURA REFORÇADA — para a etiqueta que as leituras normais não resolveram (muitas
  // vezes é só falta de leitura, não erro). Mais resolução e várias tentativas
  // independentes: página inteira em dois modos de OCR e cada linha com cara de número
  // de pedido relida em três tamanhos e dois modos. Todas as leituras são juntadas e
  // o número só vale se exatamente UM número lido for idêntico ao Order ID de uma guia.
  async function lerEtiquetaReforcada(pool, r, cepsPorPedido) {
    const img = await renderizarRegiao(r, CONFIG.ocr.reforco.dpi / 72, CONFIG.ocr.reforco.maxPixels);
    try {
      const vistos = new Map();   // id → nº de leituras que o trouxeram
      const anotar = (id) => vistos.set(id, (vistos.get(id) || 0) + 1);
      const linhas = [];
      for (const psm of [3, 11]) {
        const desc = await descobrirCampos(pool, img, psm);
        for (const [id, v] of desc.ids) { anotar(id); if (v.pos && !linhas.some((p) => posicaoParecida(p, v.pos))) linhas.push(v.pos); }
        const comGuia = [...vistos.keys()].filter((id) => cepsPorPedido.has(id));
        if (comGuia.length === 1 && vistos.get(comGuia[0]) >= 2) break;   // já confirmado
      }
      for (const pos of linhas.slice(0, 3)) {
        const padY = Math.max(3, Math.round(pos.h * 0.25)), padX = Math.round(pos.h);
        const x0 = Math.max(0, Math.floor(pos.x0 - padX)), x1 = Math.min(img.w, Math.ceil(pos.x1 + padX));
        const y0 = Math.max(0, Math.floor(pos.yc - pos.h / 2 - padY)), y1 = Math.min(img.h, Math.ceil(pos.yc + pos.h / 2 + padY));
        for (const alvo of [32, 48, 64]) {
          const corte = await recortarLinha(img, x0, y0, x1, y1, pos.h, alvo);
          for (const psm of [7, 13]) {
            const d = await pool.ler(corte, psm, false);
            for (const id of extrairPedidos(d.text)) anotar(id);
          }
        }
      }
      const comGuia = [...vistos.keys()].filter((id) => cepsPorPedido.has(id));
      if (comGuia.length === 1) return { id: comGuia[0], conf: null, ceps: [], cepEsperado: false, porReforco: true, idsVistos: [...vistos.keys()] };
      if (comGuia.length > 1) return { id: null, ids: null, motivo: `Leituras diferentes do número do pedido nesta etiqueta em imagem (${comGuia.join(' / ')}) — confira.`, idsVistos: [...vistos.keys()] };
      const lidos = [...vistos.keys()];
      return { id: null, motivo: lidos.length ? `O número lido na etiqueta (${lidos.join(' / ')}) não existe em nenhuma guia de remessa — confira.` : null, idsVistos: lidos };
    } finally {
      img.liberar();
    }
  }

  const chaveRegistro = (r) => `${r.arquivo.chave}#${r.indice}${r.parte ? `.${r.parte}` : ''}`;

  // opc.memoria: leituras e modelos aprendidos de uma execução anterior (para reler só
  // o que deu erro); opc.reler: modo "ler de novo só os que deram erro".
  async function lerEtiquetasPorOcr(regs, cepsPorPedido, aoProgredir, opc = {}) {
    const memoria = opc.memoria || { leituras: new Map(), modelos: new Map() };
    let pool;
    try {
      pool = await criarPoolOcr(CONFIG.ocr.workers);
    } catch (e) {
      for (const r of regs) r.ocr = { id: null, motivo: 'Esta etiqueta é uma imagem e o leitor de texto (OCR) não pôde ser carregado — verifique a conexão com a internet e tente de novo.' };
      return;
    }
    let feitas = 0;
    const progresso = () => aoProgredir(++feitas);
    const processar = async (r, m, releitura) => {
      const t0 = performance.now();
      try {
        const anterior = r.ocr;
        if (releitura) r.ocr = null;   // releitura independente; só é adotada se conferir
        const res = await lerEtiquetaPorOcr(pool, r, m, cepsPorPedido);
        if (releitura && !(res.id && cepsPorPedido.has(res.id))) { r.ocr = anterior; return; }
        if (!res.id && !res.ids && !res.motivo && anterior && anterior.motivo) res.motivo = anterior.motivo;
        r.ocr = res;
        r.pedidos = res.ids || (res.id ? [res.id] : []);
        r.ceps = res.ceps;
        // Depuração opcional: CONFIG.ocr.depuracao = [] antes de juntar.
        if (Array.isArray(CONFIG.ocr.depuracao)) {
          CONFIG.ocr.depuracao.push({ pagina: r.indice + 1, ms: Math.round(performance.now() - t0), id: res.id, ceps: res.ceps, descobertas: m.descobertas, passos: res.passos });
        }
      } catch (e) {
        console.warn('OCR falhou numa etiqueta:', e);
        r.ocr = { id: null, motivo: 'Não foi possível ler esta etiqueta em imagem.' };
      }
    };
    try {
      // Agrupa pela página (rotação e tamanho), não pela área de conteúdo: a mesma
      // etiqueta da Amazon vem ora com 1200×1800, ora com 1216×1824 pixels, e as
      // posições dos campos são procuradas numa faixa folgada de qualquer forma.
      const grupos = new Map();
      for (const r of regs) {
        // Reler só os erros: a leitura anterior que deu um Order ID de guia é mantida.
        const salvo = opc.reler ? memoria.leituras.get(chaveRegistro(r)) : null;
        if (salvo && salvo.id && cepsPorPedido.has(salvo.id)) {
          r.ocr = salvo; r.pedidos = [salvo.id]; r.ceps = [];
          progresso();
          continue;
        }
        const k = `${r.rot}|${Math.round(r.larguraPx / r.escalaPx)}x${Math.round(r.alturaPx / r.escalaPx)}`;
        if (!grupos.has(k)) grupos.set(k, []);
        grupos.get(k).push(r);
      }
      const tarefas = [], modelosOcr = [];
      for (const [k, lista] of grupos) {
        // Leituras completas (lentas): 6 por modelo, ou 3% das etiquetas em lotes grandes.
        // Ao reler os erros, o modelo já aprendido é reaproveitado e não há limite.
        let m = opc.reler ? memoria.modelos.get(k) : null;
        if (!m) m = { posId: [], posCep: [], descobertas: 0 };
        m.limiteDescobertas = opc.reler ? Infinity : Math.max(CONFIG.ocr.descobertasPorModelo, Math.ceil(lista.length * 0.03));
        memoria.modelos.set(k, m);
        modelosOcr.push([lista, m]);
        // Aprende o modelo em sequência (até o 1º sucesso); o restante vai em paralelo.
        // Etiquetas que falharam no aprendizado são relidas depois, pelas linhas aprendidas.
        let i = 0;
        const falhas = [];
        while (i < lista.length && !m.posId.length && m.descobertas < m.limiteDescobertas) {
          const r = lista[i++];
          await processar(r, m);
          if (r.pedidos.length) progresso(); else falhas.push(r);
        }
        for (const r of falhas) { if (m.posId.length) tarefas.push([r, m]); else progresso(); }
        for (; i < lista.length; i++) tarefas.push([lista[i], m]);
      }
      await executarEmPool(tarefas, CONFIG.ocr.workers * 4, ([r, m]) => processar(r, m), progresso);

      // 2ª passada: as etiquetas lidas antes de o modelo aprender os dígitos e que
      // ficaram sem número, sem guia ou sem CEP conferido são relidas uma vez com tudo
      // o que foi aprendido. A releitura só é adotada se o número for idêntico ao de uma guia.
      const semConferencia = (o) => {
        if (!o || o.ids) return false;
        if (!o.id) return true;
        return !cepsPorPedido.has(o.id);
      };
      const releitura = [];
      for (const [lista, m] of modelosOcr) {
        if (m.glifos && m.posId.length) for (const r of lista) if (semConferencia(r.ocr)) releitura.push([r, m]);
      }
      if (releitura.length) await executarEmPool(releitura, CONFIG.ocr.workers * 4, ([r, m]) => processar(r, m, true), () => {});

      // 3ª passada — leitura reforçada para o que ainda ficou sem Order ID de guia.
      // Numa execução normal vale para até 2% das etiquetas (mín. 20); ao reler os
      // erros, para todas as que faltam.
      const reforco = [];
      for (const [lista] of modelosOcr) for (const r of lista) if (semConferencia(r.ocr) || (r.ocr && r.ocr.ids)) reforco.push(r);
      const limite = opc.reler ? Infinity : Math.max(20, Math.ceil(regs.length * 0.02));
      const lista = reforco.slice(0, limite);
      if (lista.length && opc.aoReforcar) opc.aoReforcar(0, lista.length);
      await executarEmPool(lista, CONFIG.ocr.workers, async (r) => {
        try {
          const res = await lerEtiquetaReforcada(pool, r, cepsPorPedido);
          if (res.id) { r.ocr = res; r.pedidos = [res.id]; r.ceps = []; }
          else if (res.motivo && r.ocr && !r.ocr.id) r.ocr.motivo = res.motivo;
        } catch (e) {
          console.warn('Leitura reforçada falhou numa etiqueta:', e);
        }
      }, (n) => { if (opc.aoReforcar) opc.aoReforcar(n, lista.length); });
      for (const r of regs) if (r.ocr) memoria.leituras.set(chaveRegistro(r), r.ocr);
    } finally {
      await pool.encerrar();
    }
  }

  // Números de pedido muito parecidos (diferença de até 2 dígitos) — só para orientar.
  function pedidosParecidos(id, ids) {
    const out = [];
    for (const outro of ids) {
      if (outro === id || outro.length !== id.length) continue;
      let dif = 0;
      for (let i = 0; i < id.length && dif <= 2; i++) if (id[i] !== outro[i]) dif++;
      if (dif <= 2) out.push(outro);
    }
    return out;
  }

  // ═══════════════════════════ Associação ═══════════════════════════
  const local = (r) => `${r.arquivo.nome} · pág. ${r.indice + 1}${r.parte ? ` · etiqueta ${r.parte} de ${r.totalPartes}` : ''}`;
  function localGrupo(regs) {
    if (regs.length === 1) return local(regs[0]);
    return `${regs[0].arquivo.nome} · págs. ${regs[0].indice + 1}–${regs[regs.length - 1].indice + 1}`;
  }
  const assinaturaGrupo = (g) => g.paginas.map((p) => `${p.hashTexto}:${p.hashImagem}`).join('|');

  // modeloImpressao: 'destaque' (etiqueta grande + ID do pedido) ou 'deitadas'.
  function associar(arqE, arqG, modelos, modeloImpressao) {
    const problemas = [], avisos = [];
    // ctx = { etiqueta: registro, guias: [registros] } — usado só para mostrar loja e lote.
    const ctxProb = new Map();
    const prob = (pedido, motivo, locais, ctx) => {
      const p = { pedido, motivo, locais: [].concat(locais || []) };
      problemas.push(p);
      if (ctx) ctxProb.set(p, ctx);
    };
    const avis = (pedido, motivo, locais) => avisos.push({ pedido, motivo, locais: [].concat(locais || []) });

    // ── Guias de remessa: agrupa páginas por pedido ──
    const guias = new Map();
    const invalidas = new Map();
    for (const a of arqG) {
      let atual = null, anterior = null, brancas = 0, semConteudo = 0;
      for (const r of a.registros) {
        if (r.erro) { prob(null, `Não foi possível ler esta página da guia de remessa (${r.erro}).`, local(r), { guias: [r] }); atual = null; anterior = null; continue; }
        if (r.vazia) { brancas++; atual = null; anterior = null; continue; }
        // Só cabeçalho/rodapé do navegador: não é parte da guia — nem impressa, nem
        // conta como 2ª página (assim a guia de 1 página segue no modelo escolhido).
        if (r.soNavegador) { semConteudo++; continue; }
        let ids = r.pedidos;
        if (!ids.length && a.paginas === 1) {
          const n = pedidosDoNome(a.nome);
          if (n.length === 1) { ids = n; avis(n[0], 'Número do pedido da guia identificado pelo nome do arquivo.', local(r)); }
        }
        if (ids.length > 1) {
          for (const id of ids) invalidas.set(id, 'A página da guia de remessa contém mais de um número de pedido.');
          prob(null, `A página da guia de remessa contém mais de um número de pedido (${ids.join(', ')}).`, local(r), { guias: [r] });
          atual = null; anterior = null; continue;
        }
        if (ids.length === 1) {
          const id = ids[0];
          if (atual && atual.pedido === id) { atual.paginas.push(r); anterior = r; continue; }
          const grupo = { pedido: id, paginas: [r], continuacao: false, copias: null };
          const existente = guias.get(id);
          if (existente) (existente.copias || (existente.copias = [])).push(grupo);
          else guias.set(id, grupo);
          atual = grupo; anterior = r; continue;
        }
        // Página sem número: continuação somente se vier logo após uma página de guia
        // que ocupa a página até embaixo e se tiver texto próprio.
        if (atual && anterior && anterior.folgaInferior < 0.2 && r.fontes) {
          atual.paginas.push(r); atual.continuacao = true; anterior = r; continue;
        }
        prob(null, 'Número do pedido não encontrado nesta página da guia de remessa.', local(r), { guias: [r] });
        atual = null; anterior = null;
      }
      if (brancas) avis(null, `${plural(brancas, 'página em branco ignorada', 'páginas em branco ignoradas')} no arquivo de guias.`, a.nome);
      if (semConteudo) avis(null, `${plural(semConteudo, 'página sem conteúdo ignorada', 'páginas sem conteúdo ignoradas')} no arquivo de guias (só o cabeçalho e o rodapé da impressão do navegador).`, a.nome);
    }
    for (const [id, g] of guias) {
      if (!g.copias) continue;
      const ass = assinaturaGrupo(g);
      if (g.copias.every((c) => assinaturaGrupo(c) === ass)) {
        avis(id, `Guia de remessa repetida (${g.copias.length + 1}×) — usada uma única vez.`, [g, ...g.copias].map((x) => localGrupo(x.paginas)));
      } else {
        invalidas.set(id, 'Existem guias de remessa diferentes para o mesmo pedido.');
      }
    }

    // ── Etiquetas: mantém a sequência original ──
    const etiquetas = [];
    const porPedido = new Map();
    for (const a of arqE) {
      let brancas = 0;
      for (const r of a.registros) {
        if (r.erro) { prob(null, `Não foi possível ler esta página de etiqueta (${r.erro}).`, local(r), { etiqueta: r }); continue; }
        if (r.vazia) { brancas++; continue; }
        let ids = r.pedidos;
        if (!ids.length && a.paginas === 1) {
          const n = pedidosDoNome(a.nome);
          if (n.length === 1) { ids = n; avis(n[0], 'Número do pedido da etiqueta identificado pelo nome do arquivo.', local(r)); }
        }
        if (!ids.length) {
          prob(null, r.ocr ? (r.ocr.motivo || 'Não foi possível ler o número do pedido nesta etiqueta em imagem.') : 'Número do pedido não encontrado nesta etiqueta.', local(r), { etiqueta: r });
          continue;
        }
        if (ids.length > 1) { prob(null, `A página da etiqueta contém mais de um número de pedido (${ids.join(', ')}).`, local(r), { etiqueta: r }); continue; }
        const id = ids[0];
        const lista = porPedido.get(id) || [];
        const dup = lista.find((q) => q.hashTexto === r.hashTexto && q.hashImagem === r.hashImagem);
        if (dup) { avis(id, 'Etiqueta repetida — a cópia foi ignorada.', [local(dup), local(r)]); continue; }
        lista.push(r);
        porPedido.set(id, lista);
        etiquetas.push({ pedido: id, reg: r });
      }
      if (brancas) avis(null, `${plural(brancas, 'página em branco ignorada', 'páginas em branco ignoradas')} no arquivo de etiquetas.`, a.nome);
    }

    // Duas ou mais etiquetas com o mesmo número: uma etiqueta em imagem só continua se o
    // número foi conferido dígito a dígito (um erro de leitura poderia apontar para o
    // pedido de outra etiqueta).
    for (const [id, lista] of porPedido) {
      if (lista.length < 2) continue;
      const fracas = lista.filter((r) => r.ocr && !r.ocr.porGlifos);
      if (!fracas.length) continue;
      for (const r of fracas) prob(id, 'Outra etiqueta tem o mesmo número de pedido e, nesta, a leitura da imagem não pôde ser conferida dígito a dígito — confira.', local(r), { etiqueta: r });
      const fortes = lista.filter((r) => !fracas.includes(r));
      if (fortes.length) porPedido.set(id, fortes); else porPedido.delete(id);
    }

    // ── Pares ──
    const pares = [];
    const avisados = new Set();
    for (const { pedido, reg } of etiquetas) {
      if (!(porPedido.get(pedido) || []).includes(reg)) continue;   // excluída acima
      if (invalidas.has(pedido)) { prob(pedido, invalidas.get(pedido), local(reg), { etiqueta: reg }); continue; }
      const g = guias.get(pedido);
      if (!g) {
        if (reg.ocr) {
          const sim = pedidosParecidos(pedido, guias.keys());
          prob(pedido, `Guia de remessa não encontrada para este pedido (número lido na imagem da etiqueta${sim.length ? `; existe guia com número parecido: ${sim.join(', ')} — confira a etiqueta` : ''}).`, local(reg), { etiqueta: reg });
        } else {
          prob(pedido, 'Guia de remessa não encontrada para este pedido.', local(reg), { etiqueta: reg });
        }
        continue;
      }
      if (reg.anotacoes || g.paginas.some((p) => p.anotacoes)) {
        prob(pedido, 'O documento tem anotações ou campos de formulário visíveis, que não podem ser preservados na composição.', [local(reg), localGrupo(g.paginas)], { etiqueta: reg, guias: g.paginas });
        continue;
      }
      // REGRA IMUTÁVEL: a junção usa SOMENTE o Order ID, idêntico nos dois documentos
      // (todos os 17 dígitos). O CEP não é usado para juntar nem para recusar.
      const codigos = modelos.get(reg.modelo)?.codigos || null;
      // Modelo escolhido na tela: etiqueta em destaque + ID do pedido, ou etiqueta e guia
      // deitadas na mesma folha 100 × 150.
      let layout = modeloImpressao === 'deitadas'
        ? calcularLayoutModelo(reg, g.paginas, codigos)
        : calcularLayoutDestaque(reg, g.paginas, codigos, pedido);
      if (!layout.ok && modeloImpressao !== 'deitadas') {
        // Sem a declaração de conteúdo (produtos não reconhecidos na guia): a guia vai
        // inteira, no modelo deitado — nunca sai etiqueta sem o conteúdo do pedido.
        const deitado = calcularLayoutModelo(reg, g.paginas, codigos);
        if (deitado.ok) {
          avis(pedido, `Impresso no modelo "Etiqueta e guia deitadas": ${layout.motivo}.`, [local(reg), localGrupo(g.paginas)]);
          layout = deitado;
        }
      }
      if (!layout.ok) {
        // Não cabem legíveis na mesma folha: etiqueta e guia em páginas seguidas.
        const separado = calcularLayoutSeparado(reg, g.paginas, codigos);
        if (!separado.ok) {
          prob(pedido, `Não cabe em 100 × 150 mm com leitura segura: ${separado.motivo}.`, [local(reg), localGrupo(g.paginas)], { etiqueta: reg, guias: g.paginas });
          continue;
        }
        layout = separado;
      }
      const n = porPedido.get(pedido).length;
      if (n > 1 && !avisados.has(`v${pedido}`)) {
        avisados.add(`v${pedido}`);
        avis(pedido, `Pedido com ${n} etiquetas (volumes) — a guia de remessa foi repetida em cada página.`, porPedido.get(pedido).map(local));
      }
      if (g.continuacao && !avisados.has(`c${pedido}`)) {
        avisados.add(`c${pedido}`);
        avis(pedido, `Guia de remessa com ${g.paginas.length} páginas (as seguintes não trazem o número do pedido) — confira.`, localGrupo(g.paginas));
      }
      pares.push({ pedido, etiqueta: reg, guias: g.paginas, layout });
    }
    for (const [id, g] of guias) {
      if (!porPedido.has(id)) prob(id, 'Etiqueta de envio não encontrada para esta guia de remessa.', localGrupo(g.paginas), { guias: g.paginas });
    }
    // Arquivos de lotes diferentes misturados: nenhum pedido do arquivo existe do outro lado.
    const lotesTrocados = [];
    for (const a of arqE) {
      const ids = a.registros.filter((r) => r && !r.erro && r.pedidos && r.pedidos.length === 1).map((r) => r.pedidos[0]);
      if (ids.length && guias.size && !ids.some((id) => guias.has(id))) {
        lotesTrocados.push({ pedido: null, motivo: `Nenhuma das ${plural(ids.length, 'etiqueta', 'etiquetas')} deste arquivo tem guia de remessa nos arquivos de guias escolhidos — parece ser de outro lote. Confira se escolheu os arquivos certos.`, locais: [a.nome], detalhes: { loja: null, lote: loteDoArquivo(a.nome) } });
      }
    }
    for (const a of arqG) {
      const ids = [...new Set(a.registros.filter((r) => r && !r.erro && r.pedidos && r.pedidos.length === 1).map((r) => r.pedidos[0]))];
      if (ids.length && porPedido.size && !ids.some((id) => porPedido.has(id))) {
        lotesTrocados.push({ pedido: null, motivo: `Nenhuma das ${plural(ids.length, 'guia', 'guias')} deste arquivo tem etiqueta nos arquivos de etiquetas escolhidos — parece ser de outro lote. Confira se escolheu os arquivos certos.`, locais: [a.nome], detalhes: { loja: unico(a.registros.map((r) => r && r.loja)), lote: null } });
      }
    }

    // ── Loja e lote de cada problema (só informativo; não interfere na junção) ──
    // Loja: vem da guia do pedido. Para etiqueta sem guia, usa a loja das outras etiquetas
    // do mesmo arquivo (mesmo lote) que acharam guia; sem isso, fica "não identificada".
    // Lote: número do arquivo de etiquetas. Para guia sem etiqueta, usa o lote das
    // etiquetas que acharam guia no mesmo arquivo de guias, se for um só.
    const lojasPorArqE = new Map(), lotesPorArqG = new Map();
    for (const { pedido, reg } of etiquetas) {
      const g = guias.get(pedido);
      if (!g) continue;
      const loja = lojaDaGuia(g.paginas);
      if (loja) (lojasPorArqE.get(reg.arquivo) || lojasPorArqE.set(reg.arquivo, new Set()).get(reg.arquivo)).add(loja);
      const lote = loteDoArquivo(reg.arquivo.nome);
      const ag = g.paginas[0].arquivo;
      if (lote) (lotesPorArqG.get(ag) || lotesPorArqG.set(ag, new Set()).get(ag)).add(lote);
    }
    for (const [p, ctx] of ctxProb) {
      let loja = null, lote = null;
      if (ctx.guias && ctx.guias.length) {
        loja = lojaDaGuia(ctx.guias);
        lote = unico(lotesPorArqG.get(ctx.guias[0].arquivo));
      }
      if (ctx.etiqueta) {
        lote = loteDoArquivo(ctx.etiqueta.arquivo.nome) || lote;
        if (!loja && p.pedido && guias.has(p.pedido)) loja = lojaDaGuia(guias.get(p.pedido).paginas);
        if (!loja) loja = unico(lojasPorArqE.get(ctx.etiqueta.arquivo));
      }
      p.detalhes = { loja, lote };
    }
    problemas.unshift(...lotesTrocados);
    return { pares, problemas, avisos };
  }

  // ═══════════════════════════ Layout 100 × 150 mm ═══════════════════════════
  // Escala mínima da etiqueta para manter códigos de barras, QR Code e texto legíveis.
  function limitesEtiqueta(etq, codigos) {
    const LG = CONFIG.legibilidade;
    const tL = medianaFontes([etq.fontes]);
    const limites = [];
    // Um código que já está abaixo do mínimo no original não pode ser reduzido (escala ≥ 1).
    if (codigos && codigos.mod1D) limites.push({ s: Math.min(1, LG.barraMinMm / codigos.mod1D), tipo: '1d' });
    if (codigos && codigos.modQR) limites.push({ s: Math.min(1, LG.moduloQrMinMm / codigos.modQR), tipo: 'qr' });
    if (tL) limites.push({ s: LG.textoEtiquetaMinPt / tL, tipo: 'texto' });
    if (!(codigos && (codigos.mod1D || codigos.modQR))) limites.push({ s: LG.escalaMinEtiqueta, tipo: 'geral' });
    return { tL, limites, sLmin: Math.max(0, ...limites.map((x) => x.s)) };
  }

  // Etiqueta no topo, guia embaixo. A etiqueta recebe o maior tamanho possível,
  // desde que a guia continue legível; a guia ocupa todo o espaço restante.
  function calcularLayout(etq, paginasGuia, codigos) {
    const C = CONFIG, LG = C.legibilidade;
    const PW = C.paginaMm.largura * MM, PH = C.paginaMm.altura * MM;
    const M = C.margemMm * MM, G = C.espacoMm * MM, GS = C.espacoPaginasGuiaMm * MM;
    const Aw = PW - 2 * M, Ah = PH - 2 * M;
    const lw = etq.dw, lh = etq.dh;
    const sw = Math.max(...paginasGuia.map((p) => p.dw));
    const sh = paginasGuia.reduce((acc, p) => acc + p.dh, 0);
    const extra = (paginasGuia.length - 1) * GS;
    const falha = (motivo) => ({ ok: false, motivo });

    // Escala mínima da etiqueta (códigos de barras, QR Code e texto).
    const { tL, limites, sLmin } = limitesEtiqueta(etq, codigos);

    // Escala mínima da guia (texto).
    const tS = medianaFontes(paginasGuia.map((p) => p.fontes));
    const sSmin = tS ? LG.textoGuiaMinPt / tS : LG.escalaMinGuia;
    const sSmaxW = Math.min(Aw / sw, C.escalaMaxima);
    if (sSmaxW < sSmin) {
      return falha(tS
        ? `o texto da guia de remessa ficaria com ${fmtDec(tS * sSmaxW, 1)} pt (mínimo ${fmtDec(LG.textoGuiaMinPt, 1)} pt)`
        : 'a guia de remessa precisaria ser reduzida demais');
    }

    const alturaEtiqueta = Ah - G - extra - sh * sSmin;
    if (alturaEtiqueta <= lh * 0.05) {
      return falha(`a guia de remessa${paginasGuia.length > 1 ? ` (${paginasGuia.length} páginas)` : ''} ocupa a página inteira mesmo no menor tamanho legível, sem espaço para a etiqueta`);
    }
    const sLmax = Math.min(Aw / lw, C.escalaMaxima, alturaEtiqueta / lh);
    if (!(sLmax >= sLmin)) {
      const s = Math.max(0, sLmax);
      const pior = limites.slice().sort((a, b) => b.s - a.s)[0];
      let detalhe = 'a etiqueta precisaria ser reduzida demais';
      if (pior.tipo === '1d') {
        detalhe = codigos.mod1D < LG.barraMinMm
          ? `o código de barras da etiqueta já tem barras de ${fmtDec(codigos.mod1D, 2)} mm no original e não pode ser reduzido (ficaria com ${fmtDec(codigos.mod1D * s, 2)} mm)`
          : `as barras do código de barras ficariam com ${fmtDec(codigos.mod1D * s, 2)} mm (mínimo ${fmtDec(LG.barraMinMm, 2)} mm)`;
      } else if (pior.tipo === 'qr') {
        detalhe = codigos.modQR < LG.moduloQrMinMm
          ? `o QR Code da etiqueta já tem módulos de ${fmtDec(codigos.modQR, 2)} mm no original e não pode ser reduzido (ficaria com ${fmtDec(codigos.modQR * s, 2)} mm)`
          : `o QR Code ficaria com módulos de ${fmtDec(codigos.modQR * s, 2)} mm (mínimo ${fmtDec(LG.moduloQrMinMm, 2)} mm)`;
      }
      else if (pior.tipo === 'texto') detalhe = `o texto da etiqueta ficaria com ${fmtDec(tL * s, 1)} pt (mínimo ${fmtDec(LG.textoEtiquetaMinPt, 1)} pt)`;
      else detalhe = `a etiqueta ficaria com ${fmtInt(Math.round(s * 100))}% do tamanho original (mínimo ${fmtInt(Math.round(LG.escalaMinEtiqueta * 100))}%)`;
      if (paginasGuia.length > 1) detalhe += `; a guia de remessa tem ${paginasGuia.length} páginas`;
      return falha(detalhe);
    }
    const sL = sLmax;
    const sS = Math.min(sSmaxW, (Ah - G - extra - lh * sL) / sh);
    if (sS < sSmin * 0.999) return falha('a guia de remessa ficaria pequena demais');

    const etqW = lw * sL, etqH = lh * sL;
    const posEtq = { x: M + (Aw - etqW) / 2, y: PH - M - etqH, s: sL, w: etqW, h: etqH };
    const posGuias = [];
    let topo = M + sh * sS + extra;
    for (const p of paginasGuia) {
      const w = p.dw * sS, h = p.dh * sS;
      topo -= h;
      posGuias.push({ x: M + (Aw - w) / 2, y: topo, s: sS, w, h });
      topo -= GS;
    }
    return {
      ok: true, modo: 'junto', sL, sS,
      folhas: [[{ reg: etq, pos: posEtq }, ...paginasGuia.map((p, j) => ({ reg: p, pos: posGuias[j] }))]],
      medidas: {
        barraMm: codigos && codigos.mod1D ? codigos.mod1D * sL : null,
        moduloQrMm: codigos && codigos.modQR ? codigos.modQR * sL : null,
        textoEtiquetaPt: tL ? tL * sL : null,
        textoGuiaPt: tS ? tS * sS : null,
      },
    };
  }

  // MODELO "ETIQUETA EM DESTAQUE" (folha 100 × 150 mm em pé), no estilo da etiqueta da
  // Shopee: a etiqueta no maior tamanho possível e, embaixo, uma faixa com o ID do pedido
  // (Order ID) em letras grandes e a declaração de conteúdo — os produtos (SKU, descrição
  // e quantidade) lidos do texto da guia de remessa do MESMO pedido. A guia em si não é
  // impressa. Sem os produtos reconhecidos, devolve falha (o par sai no modelo deitado).
  function calcularLayoutDestaque(etq, paginasGuia, codigos, pedido) {
    const C = CONFIG, MD = C.modelo, D = C.destaque;
    const PW = C.paginaMm.largura * MM, PH = C.paginaMm.altura * MM;
    const M = C.margemMm * MM, G = C.espacoMm * MM;
    const Aw = PW - 2 * M, Ah = PH - 2 * M;
    const falha = (motivo, semProdutos) => ({ ok: false, motivo, semProdutos });
    const itens = paginasGuia.length === 1 ? paginasGuia[0].itens : null;
    if (!itens || !itens.length) return falha('os produtos da guia de remessa não foram reconhecidos', true);
    // Faixa: a maior letra da tabela que caiba na altura máxima.
    let planta = null;
    for (const tam of D.tabelaPt) {
      planta = planejarFaixa(pedido, itens, Aw, tam);
      if (planta.altura <= D.faixaMaxMm * MM) break;
    }
    if (planta.altura > D.faixaMaxMm * MM) return falha('a lista de produtos da guia é grande demais para caber junto com a etiqueta', true);
    const faixaH = planta.altura;
    // Etiqueta em pé, ou deitada se assim ela ficar maior.
    const opcoes = [0, 90].map((giro) => {
      const w = giro ? etq.dh : etq.dw, h = giro ? etq.dw : etq.dh;
      return { giro, w, h, s: Math.min(C.escalaMaxima, Aw / w, (Ah - faixaH - G) / h) };
    }).sort((a, b) => b.s - a.s);
    const { giro, w, h, s: sL } = opcoes[0];
    const { tL } = limitesEtiqueta(etq, codigos);
    const barra = codigos && codigos.mod1D ? codigos.mod1D * sL : null;
    const qr = codigos && codigos.modQR ? codigos.modQR * sL : null;
    if (barra != null && barra < MD.barraMinMm) return falha(`as barras do código de barras ficariam com ${fmtDec(barra, 2)} mm (mínimo ${fmtDec(MD.barraMinMm, 2)} mm)`);
    if (qr != null && qr < MD.moduloQrMinMm) return falha(`o QR Code ficaria com módulos de ${fmtDec(qr, 2)} mm (mínimo ${fmtDec(MD.moduloQrMinMm, 2)} mm)`);
    if (tL && tL * sL < MD.textoEtiquetaMinPt) return falha(`o texto da etiqueta ficaria com ${fmtDec(tL * sL, 1)} pt`);
    const etqW = w * sL, etqH = h * sL;
    const posEtq = { x: (PW - etqW) / 2, y: PH - M - etqH, s: sL, w: etqW, h: etqH, giro };
    // A faixa fica logo abaixo da etiqueta; sobra de altura vai para baixo dela.
    const posFaixa = { x: M, y: PH - M - etqH - G - faixaH, w: Aw, h: faixaH, planta };
    return {
      ok: true, modo: 'destaque', sL, sS: null,
      folhas: [[{ reg: etq, pos: posEtq }, { faixaPedido: pedido, pos: posFaixa }]],
      medidas: { barraMm: barra, moduloQrMm: qr, textoEtiquetaPt: tL ? tL * sL : null, textoGuiaPt: null },
    };
  }
  // MODELO DO USUÁRIO (folha 100 × 150 mm em pé, como o PDF de exemplo dele): etiqueta
  // e guia de remessa deitadas (giradas 90°), a etiqueta em cima ocupando toda a largura
  // e a guia embaixo, no espaço que sobra. Só escala proporcional e giro de 90°.
  function calcularLayoutModelo(etq, paginasGuia, codigos) {
    const C = CONFIG, LG = C.legibilidade, MD = C.modelo;
    const PW = C.paginaMm.largura * MM, PH = C.paginaMm.altura * MM;
    const M = C.margemMm * MM, G = C.espacoMm * MM, GS = C.espacoPaginasGuiaMm * MM;
    const Aw = PW - 2 * M, Ah = PH - 2 * M;
    const falha = (motivo) => ({ ok: false, motivo });
    const GIRO = 90;
    // Medidas já deitadas (largura ↔ altura).
    const lw = etq.dh, lh = etq.dw;
    const sw = Math.max(...paginasGuia.map((p) => p.dh));
    const sh = paginasGuia.reduce((acc, p) => acc + p.dw, 0);
    const extra = (paginasGuia.length - 1) * GS;

    const tS = medianaFontes(paginasGuia.map((p) => p.fontes));
    const sSmin = tS ? MD.textoGuiaMinPt / tS : LG.escalaMinGuia;
    const sSmaxW = Math.min(C.escalaMaxima, Aw / sw);
    if (sSmaxW < sSmin) {
      return falha(tS ? `o texto da guia de remessa ficaria com ${fmtDec(tS * sSmaxW, 1)} pt` : 'a guia de remessa precisaria ser reduzida demais');
    }
    // A etiqueta fica com a largura toda, desde que sobre altura para a guia legível.
    const alturaParaEtiqueta = Ah - G - extra - sh * sSmin;
    const sL = Math.min(C.escalaMaxima, Aw / lw, alturaParaEtiqueta / lh);
    const { tL } = limitesEtiqueta(etq, codigos);
    const barra = codigos && codigos.mod1D ? codigos.mod1D * sL : null;
    const qr = codigos && codigos.modQR ? codigos.modQR * sL : null;
    if (!(sL > 0)) return falha('a guia de remessa ocupa a página inteira, sem espaço para a etiqueta');
    if (barra != null && barra < MD.barraMinMm) return falha(`as barras do código de barras ficariam com ${fmtDec(barra, 2)} mm (mínimo ${fmtDec(MD.barraMinMm, 2)} mm)`);
    if (qr != null && qr < MD.moduloQrMinMm) return falha(`o QR Code ficaria com módulos de ${fmtDec(qr, 2)} mm (mínimo ${fmtDec(MD.moduloQrMinMm, 2)} mm)`);
    if (tL && tL * sL < MD.textoEtiquetaMinPt) return falha(`o texto da etiqueta ficaria com ${fmtDec(tL * sL, 1)} pt`);
    if (barra == null && qr == null && !tL && sL < LG.escalaMinEtiqueta) return falha('a etiqueta precisaria ser reduzida demais');

    const etqW = lw * sL, etqH = lh * sL;
    const posEtq = { x: (PW - etqW) / 2, y: PH - M - etqH, s: sL, w: etqW, h: etqH, giro: GIRO };
    const sS = Math.min(sSmaxW, (Ah - G - extra - etqH) / sh);
    const itens = [{ reg: etq, pos: posEtq }];
    let topo = PH - M - etqH - G;
    for (const p of paginasGuia) {
      const w = p.dh * sS, h = p.dw * sS;
      topo -= h;
      itens.push({ reg: p, pos: { x: (PW - w) / 2, y: topo, s: sS, w, h, giro: GIRO } });
      topo -= GS;
    }
    return {
      ok: true, modo: 'modelo', sL, sS, folhas: [itens],
      medidas: { barraMm: barra, moduloQrMm: qr, textoEtiquetaPt: tL ? tL * sL : null, textoGuiaPt: tS ? tS * sS : null },
    };
  }

  // Quando etiqueta e guia não cabem legíveis na mesma folha: etiqueta numa página de
  // 100 × 150 mm e, logo em seguida, a guia de remessa do MESMO pedido na(s) seguinte(s).
  // Cada documento fica no maior tamanho que a página permite, centralizado.
  function calcularLayoutSeparado(etq, paginasGuia, codigos) {
    const C = CONFIG, LG = C.legibilidade;
    const PW = C.paginaMm.largura * MM, PH = C.paginaMm.altura * MM;
    const M = C.margemMm * MM, GS = C.espacoPaginasGuiaMm * MM;
    const Aw = PW - 2 * M, Ah = PH - 2 * M;
    const falha = (motivo) => ({ ok: false, motivo });
    const centro = (w, h, s) => ({ x: (PW - w * s) / 2, y: (PH - h * s) / 2, s, w: w * s, h: h * s });

    // Etiqueta sozinha.
    const { tL, limites, sLmin } = limitesEtiqueta(etq, codigos);
    const sL = Math.min(C.escalaMaxima, Aw / etq.dw, Ah / etq.dh);
    // Etiqueta de 100 × 150 mm (4 × 6") que já é a própria etiqueta térmica: vai no
    // maior tamanho que a página permite (≥ 90% do tamanho de impressão dela), o mesmo
    // que se fosse impressa direto. Fora isso, valem os mínimos de legibilidade.
    const ehEtiquetaTermica = Math.abs(etq.dw / etq.dh - Aw / Ah) < 0.08;
    // Etiqueta 4×6" ampliada numa folha A4: na página 100 × 150 ela volta ao tamanho
    // para o qual foi feita. Vale se a barra estreita tiver ao menos 1 ponto a 203 dpi.
    const tamanhoProprio = ehEtiquetaTermica && limites.every((x) => x.tipo !== 'texto' || x.s <= sL)
      && (!codigos || !codigos.mod1D || codigos.mod1D * sL >= 0.125)
      && (!codigos || !codigos.modQR || codigos.modQR * sL >= 0.125);
    if (!tamanhoProprio && sL < sLmin) {
      const pior = limites.slice().sort((a, b) => b.s - a.s)[0];
      if (pior && pior.tipo === '1d') return falha(`mesmo numa página só para a etiqueta, as barras do código de barras ficariam com ${fmtDec(codigos.mod1D * sL, 2)} mm`);
      if (pior && pior.tipo === 'qr') return falha(`mesmo numa página só para a etiqueta, o QR Code ficaria com módulos de ${fmtDec(codigos.modQR * sL, 2)} mm`);
      if (pior && pior.tipo === 'texto') return falha(`mesmo numa página só para a etiqueta, o texto ficaria com ${fmtDec(tL * sL, 1)} pt`);
      return falha('mesmo numa página só para a etiqueta, ela precisaria ser reduzida demais');
    }
    const folhas = [[{ reg: etq, pos: centro(etq.dw, etq.dh, sL) }]];

    // Guia de remessa: todas as páginas juntas, se couberem legíveis; senão, uma por folha.
    const tS = medianaFontes(paginasGuia.map((p) => p.fontes));
    const sSmin = tS ? LG.textoGuiaMinPt / tS : LG.escalaMinGuia;
    const sw = Math.max(...paginasGuia.map((p) => p.dw));
    const sh = paginasGuia.reduce((acc, p) => acc + p.dh, 0);
    const extra = (paginasGuia.length - 1) * GS;
    const sJunto = Math.min(C.escalaMaxima, Aw / sw, (Ah - extra) / sh);
    let sS = sJunto;
    if (sJunto >= sSmin) {
      const folha = [];
      let topo = (PH + sh * sJunto + extra) / 2;
      for (const p of paginasGuia) {
        const w = p.dw * sJunto, h = p.dh * sJunto;
        topo -= h;
        folha.push({ reg: p, pos: { x: (PW - w) / 2, y: topo, s: sJunto, w, h } });
        topo -= GS;
      }
      folhas.push(folha);
    } else {
      sS = Infinity;
      for (const p of paginasGuia) {
        const s = Math.min(C.escalaMaxima, Aw / p.dw, Ah / p.dh);
        if (s < sSmin) {
          return falha(tS
            ? `o texto da guia de remessa ficaria com ${fmtDec(tS * s, 1)} pt mesmo numa página só para ela (mínimo ${fmtDec(LG.textoGuiaMinPt, 1)} pt)`
            : 'a guia de remessa precisaria ser reduzida demais mesmo numa página só para ela');
        }
        sS = Math.min(sS, s);
        folhas.push([{ reg: p, pos: centro(p.dw, p.dh, s) }]);
      }
    }
    return {
      ok: true, modo: 'separado', sL, sS, folhas,
      medidas: {
        barraMm: codigos && codigos.mod1D ? codigos.mod1D * sL : null,
        moduloQrMm: codigos && codigos.modQR ? codigos.modQR * sL : null,
        textoEtiquetaPt: tL ? tL * sL : null,
        textoGuiaPt: tS ? tS * sS : null,
      },
    };
  }

  // Matriz que desenha o XObject (já no sistema da página original) com escala s,
  // na rotação de exibição da página original, a partir do canto inferior esquerdo (X, Y).
  function matrizDesenho(rot, s, X, Y, bw, bh) {
    switch (rot) {
      case 90: return [0, -s, s, 0, X, Y + bw * s];
      case 180: return [-s, 0, 0, -s, X + bw * s, Y + bh * s];
      case 270: return [0, s, -s, 0, X + bh * s, Y];
      default: return [s, 0, 0, s, X, Y];
    }
  }

  // ═══════════════════════════ Composição vetorial (pdf-lib) ═══════════════════════════
  // Cria um Form XObject a partir da página original, reaproveitando o fluxo de
  // conteúdo original (mesmos bytes), os recursos (fontes, imagens) e o grupo de
  // transparência. A BBox recorta somente o branco externo.
  function criarXObject(saida, copiador, origem, indice, caixa) {
    const N = (n) => L.PDFName.of(n);
    const ctx = saida.context, sctx = origem.context;
    const no = origem.getPage(indice).node;

    const recursosOrig = no.getInheritableAttribute(N('Resources'));
    const recursos = recursosOrig ? copiador.copy(recursosOrig) : ctx.obj({});
    const fluxos = [];
    const conteudo = no.get(N('Contents'));
    const c = conteudo ? sctx.lookup(conteudo) : null;
    if (c instanceof L.PDFArray) {
      for (let i = 0; i < c.size(); i++) { const s = sctx.lookup(c.get(i)); if (s instanceof L.PDFStream) fluxos.push(s); }
    } else if (c instanceof L.PDFStream) {
      fluxos.push(c);
    }

    const { l, b, r, t } = caixa;
    const dic = {
      Type: 'XObject', Subtype: 'Form', FormType: 1,
      BBox: [l, b, r, t],
      Matrix: [1, 0, 0, 1, -l, -b],
      Resources: recursos,
    };
    const grupo = no.get(N('Group'));
    if (grupo) dic.Group = copiador.copy(grupo);

    let fluxo;
    if (fluxos.length === 1 && fluxos[0] instanceof L.PDFRawStream) {
      const raw = fluxos[0];
      const filtro = raw.dict.get(N('Filter'));
      const parametros = raw.dict.get(N('DecodeParms'));
      if (filtro) dic.Filter = copiador.copy(filtro);
      if (parametros) dic.DecodeParms = copiador.copy(parametros);
      fluxo = L.PDFRawStream.of(ctx.obj(dic), raw.contents);
    } else {
      const partes = fluxos.map((s) => (s instanceof L.PDFRawStream ? L.decodePDFRawStream(s).decode() : s.getContents()));
      const total = partes.reduce((acc, p) => acc + p.length + 1, 0);
      const buf = new Uint8Array(total);
      let o = 0;
      for (const p of partes) { buf.set(p, o); o += p.length; buf[o++] = 0x0a; }
      fluxo = ctx.flateStream(buf, dic);
    }
    return ctx.register(fluxo);
  }

  function desenhar(pagina, ref, reg, pos) {
    const bw = reg.caixa.r - reg.caixa.l, bh = reg.caixa.t - reg.caixa.b;
    const m = matrizDesenho((reg.rot + (pos.giro || 0)) % 360, pos.s, pos.x, pos.y, bw, bh);
    const nome = pagina.node.newXObject('Doc', ref);
    pagina.pushOperators(
      L.pushGraphicsState(),
      L.concatTransformationMatrix(m[0], m[1], m[2], m[3], m[4], m[5]),
      L.drawObject(nome),
      L.popGraphicsState(),
    );
  }

  // Desenho da faixa da guia (ID do pedido + declaração de conteúdo). A mesma planta é
  // usada para medir a altura no layout e para desenhar, com as métricas da Helvetica.
  const metricas = {};
  function fonteMetrica(negrito) {
    const k = negrito ? 'b' : 'n';
    if (!metricas[k]) {
      try { metricas[k] = L.StandardFontEmbedder.for(negrito ? L.StandardFonts.HelveticaBold : L.StandardFonts.Helvetica); }
      catch (_) { metricas[k] = { widthOfTextAtSize: (t, s) => t.length * s * (negrito ? 0.6 : 0.55) }; }
    }
    return metricas[k];
  }
  // Só caracteres que a Helvetica padrão do PDF consegue escrever (WinAnsi).
  const WINANSI_EXTRA = '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ';
  const limparTexto = (s) => String(s || '').normalize('NFC').replace(/\s+/g, ' ')
    .split('').filter((c) => c.charCodeAt(0) >= 32 && (c.charCodeAt(0) <= 255 || WINANSI_EXTRA.includes(c))).join('').trim();

  function quebrarTexto(texto, negrito, tam, largura, maxLinhas) {
    const f = fonteMetrica(negrito);
    const larg = (s) => f.widthOfTextAtSize(s, tam);
    const linhas = [];
    let atual = '';
    for (const palavra of texto.split(' ')) {
      const tentativa = atual ? `${atual} ${palavra}` : palavra;
      if (larg(tentativa) <= largura) { atual = tentativa; continue; }
      if (atual) linhas.push(atual);
      atual = palavra;
      while (larg(atual) > largura && atual.length > 1) {   // palavra maior que a coluna
        let n = atual.length - 1;
        while (n > 1 && larg(atual.slice(0, n)) > largura) n--;
        linhas.push(atual.slice(0, n)); atual = atual.slice(n);
      }
    }
    if (atual) linhas.push(atual);
    if (linhas.length > maxLinhas) {
      const cortadas = linhas.slice(0, maxLinhas);
      let ultima = cortadas[maxLinhas - 1];
      while (ultima.length > 1 && larg(`${ultima}…`) > largura) ultima = ultima.slice(0, -1);
      cortadas[maxLinhas - 1] = `${ultima}…`;
      return cortadas;
    }
    return linhas;
  }

  // Planta da faixa (coordenadas a partir do canto superior esquerdo da faixa, em pt).
  function planejarFaixa(pedido, itens, largura, tam) {
    const D = CONFIG.destaque;
    const ops = [];
    const texto = (s, x, base, t, negrito) => ops.push({ tipo: 'texto', s, x, base, t, negrito });
    const linha = (x1, y1, x2, y2) => ops.push({ tipo: 'linha', x1, y1, x2, y2 });
    const pad = 4;
    let y = 0;
    // 1) ID do pedido, grande.
    const rotulo = 'ID DO PEDIDO (ORDER ID)';
    const tamId = Math.min(D.idPtMax, (largura - 2 * pad) / fonteMetrica(true).widthOfTextAtSize(pedido, 1));
    texto(rotulo, pad, y + pad + D.rotuloPt * 0.8, D.rotuloPt, false);
    y += pad + D.rotuloPt + 2;
    texto(pedido, (largura - fonteMetrica(true).widthOfTextAtSize(pedido, tamId)) / 2, y + tamId * 0.75, tamId, true);
    y += tamId * 0.78 + pad;
    if (!itens) return { altura: y, ops };
    // 2) Declaração de conteúdo: CÓDIGO | PRODUTO | Q.
    linha(0, y, largura, y);
    const lh = tam * 1.18, p = 1.8;
    const totalQ = itens.reduce((acc, it) => acc + it.quantidade, 0);
    const skus = itens.map((it) => limparTexto(it.sku) || '—');
    const wQ = Math.max(fonteMetrica(true).widthOfTextAtSize('Q.', tam), ...itens.map((it) => fonteMetrica(false).widthOfTextAtSize(String(it.quantidade), tam))) + 2 * p + 2;
    const wCod = Math.min(largura * 0.3, Math.max(fonteMetrica(true).widthOfTextAtSize('CÓDIGO', tam), ...skus.map((s) => fonteMetrica(false).widthOfTextAtSize(s, tam))) + 2 * p);
    const xProd = wCod, xQ = largura - wQ;
    const cabecalho = quebrarTexto(`PRODUTO (PEDIDO ${pedido} · ITENS: ${itens.length} · QUANT.: ${totalQ})`, true, tam, xQ - xProd - 2 * p, 2);
    const linhasCab = Math.max(1, cabecalho.length);
    const topoTabela = y;
    texto('CÓDIGO', p, y + p + tam * 0.8, tam, true);
    cabecalho.forEach((l, i) => texto(l, xProd + p, y + p + tam * 0.8 + i * lh, tam, true));
    texto('Q.', xQ + p, y + p + tam * 0.8, tam, true);
    y += linhasCab * lh + 2 * p;
    itens.forEach((it, k) => {
      linha(0, y, largura, y);
      const cod = quebrarTexto(skus[k], false, tam, wCod - 2 * p, 2);
      const desc = quebrarTexto(limparTexto(it.descricao), false, tam, xQ - xProd - 2 * p, D.linhasPorItem);
      const n = Math.max(cod.length, desc.length, 1);
      cod.forEach((l, i) => texto(l, p, y + p + tam * 0.8 + i * lh, tam, false));
      desc.forEach((l, i) => texto(l, xProd + p, y + p + tam * 0.8 + i * lh, tam, false));
      texto(String(it.quantidade), xQ + p, y + p + tam * 0.8, tam, true);
      y += n * lh + 2 * p;
    });
    linha(xProd, topoTabela, xProd, y);
    linha(xQ, topoTabela, xQ, y);
    return { altura: y, ops };
  }

  // Desenha a faixa: moldura e a planta calculada no layout.
  function desenharFaixaPedido(pagina, fontes, pos) {
    const preto = L.rgb(0, 0, 0);
    const topo = pos.y + pos.h;
    pagina.drawRectangle({ x: pos.x, y: pos.y, width: pos.w, height: pos.h, borderColor: preto, borderWidth: 1.2 });
    for (const o of pos.planta.ops) {
      if (o.tipo === 'linha') {
        pagina.drawLine({ start: { x: pos.x + o.x1, y: topo - o.y1 }, end: { x: pos.x + o.x2, y: topo - o.y2 }, thickness: 0.7, color: preto });
      } else {
        pagina.drawText(o.s, { x: pos.x + o.x, y: topo - o.base, size: o.t, font: o.negrito ? fontes.negrito : fontes.normal, color: preto });
      }
    }
  }
  async function compor(pares, problemas, aoProgredir) {
    const PW = CONFIG.paginaMm.largura * MM, PH = CONFIG.paginaMm.altura * MM;
    const saida = await L.PDFDocument.create();
    const agora = new Date();
    saida.setTitle('Etiquetas e guias de remessa');
    saida.setCreator('Integrador de Etiquetas e Guias de Remessa');
    saida.setProducer('pdf-lib');
    saida.setCreationDate(agora);
    saida.setModificationDate(agora);
    try {
      const pref = saida.catalog.getOrCreateViewerPreferences();
      pref.setPrintScaling(L.PrintScaling.None);   // imprimir em tamanho real
      pref.setPickTrayByPDFSize(true);
    } catch (_) { /* opcional */ }

    const origens = new Map();
    const cache = new Map();
    async function origem(arq) {
      let o = origens.get(arq.id);
      if (!o) {
        try {
          const bytes = new Uint8Array(await arq.file.arrayBuffer());
          const doc = await L.PDFDocument.load(bytes, { updateMetadata: false, parseSpeed: 5000 });
          o = { doc, copiador: L.PDFObjectCopier.for(doc.context, saida.context) };
        } catch (e) {
          const protegido = e && (e.name === 'EncryptedPDFError' || /encrypt/i.test(e.message || ''));
          o = { erro: protegido ? 'o PDF está protegido (criptografado) e não pode ser usado na composição' : 'não foi possível processar o arquivo PDF' };
        }
        origens.set(arq.id, o);
      }
      if (o.erro) throw new Error(o.erro);
      return o;
    }
    async function xobj(reg) {
      const chave = `${reg.arquivo.id}:${reg.indice}:${reg.parte || 0}`;
      let ref = cache.get(chave);
      if (!ref) {
        const o = await origem(reg.arquivo);
        ref = criarXObject(saida, o.copiador, o.doc, reg.indice, reg.caixa);
        cache.set(chave, ref);
      }
      return ref;
    }

    let fontes = null;   // Helvetica (padrão do PDF) para a faixa do ID do pedido
    const incluidos = [];
    for (let i = 0; i < pares.length; i++) {
      const p = pares[i];
      try {
        // Prepara tudo antes de criar as páginas: um pedido entra inteiro ou não entra.
        const folhas = [];
        for (const itens of p.layout.folhas) {
          const refs = [];
          for (const it of itens) refs.push(it.reg ? await xobj(it.reg) : null);
          if (!fontes && itens.some((it) => it.faixaPedido)) {
            fontes = { negrito: await saida.embedFont(L.StandardFonts.HelveticaBold), normal: await saida.embedFont(L.StandardFonts.Helvetica) };
          }
          folhas.push({ itens, refs });
        }
        for (const { itens, refs } of folhas) {
          const pagina = saida.addPage([PW, PH]);
          pagina.drawRectangle({ x: 0, y: 0, width: PW, height: PH, color: L.rgb(1, 1, 1) });
          itens.forEach((it, j) => (it.faixaPedido ? desenharFaixaPedido(pagina, fontes, it.pos) : desenhar(pagina, refs[j], it.reg, it.pos)));
        }
        incluidos.push(p);
      } catch (e) {
        problemas.push({ pedido: p.pedido, motivo: `Falha ao montar a página: ${e && e.message ? e.message : e}.`, locais: [local(p.etiqueta), localGrupo(p.guias)], detalhes: { loja: lojaDaGuia(p.guias), lote: loteDoArquivo(p.etiqueta.arquivo.nome) } });
      }
      if (i % 25 === 0) { aoProgredir((i + 1) / pares.length, i + 1); await pausa(); }
    }
    aoProgredir(1, pares.length);
    return { saida, incluidos };
  }

  async function gerarBytes(saida, aoProgredir) {
    if (typeof saida.flush === 'function' && L.PDFWriter && typeof L.PDFWriter.forContext === 'function') {
      try {
        await saida.flush();
        const escritor = L.PDFWriter.forContext(saida.context, 2000);
        const total = Math.max(1, saida.context.largestObjectNumber * 2);
        const original = escritor.shouldWaitForTick;
        if (typeof original === 'function') {
          let n = 0;
          escritor.shouldWaitForTick = (k) => {
            n += k;
            if (n % 2000 === 0) aoProgredir(Math.min(1, n / total));
            return original(k);
          };
        }
        return await escritor.serializeToBuffer();
      } catch (e) {
        console.warn('Gravação direta indisponível; usando save():', e);
      }
    }
    return saida.save({ useObjectStreams: false, objectsPerTick: 2000 });
  }

  // ═══════════════════════════ Estado e interface ═══════════════════════════
  // memoria: leituras e modelos da última execução, para "Ler de novo só os que deram erro".
  // manualGrupos: pedidos que o usuário mudou de grupo à mão (pedido → id do grupo).
  const estado = { etiquetas: [], guias: [], processando: false, resultado: null, pronto: false, memoria: null, manualGrupos: new Map() };
  let seq = 0;

  const el = {
    btnJuntar: $('#btn-juntar'),
    estadoLibs: $('#estado-bibliotecas'),
    erroGeral: $('#erro-geral'),
    progresso: $('#progresso'),
    barra: $('#progresso .barra'),
    barraPreench: $('#progresso .barra-preenchimento'),
    progTexto: $('#progresso-texto'),
    progPct: $('#progresso-pct'),
    resultado: $('#resultado'),
    resumo: $('#resumo'),
    btnBaixar: $('#btn-baixar'),
    btnReler: $('#btn-reler'),
    dica: $('#dica-impressao'),
    problemas: $('#problemas'),
    blocoPrevia: $('#bloco-previa'),
    previa: $('#previa'),
    amp: $('#ampliacao'),
    ampTitulo: $('#ampliacao-titulo'),
    ampCorpo: $('#ampliacao .ampliacao-corpo'),
    ampGrupo: $('#amp-grupo'),
    ampGrupoRotulo: $('#ampliacao .amp-grupo'),
    gruposRes: $('#grupos-resultado'),
    gruposLista: $('#grupos-lista'),
    btnImprimirSel: $('#btn-imprimir-sel'),
    btnBaixarSel: $('#btn-baixar-sel'),
    filtroPrevia: $('#filtro-previa'),
    gruposCadastro: $('#grupos-cadastro'),
    gruposContagem: $('#grupos-contagem'),
    gruposDetalhes: $('#grupos-detalhes'),
    grupoForm: $('#grupo-form'),
    btnNovoGrupo: $('#btn-novo-grupo'),
  };

  const ICONE_PDF = '<svg class="arquivo-icone" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 2h8l6 6v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Zm7 1.5V9h5.5L13 3.5ZM7 13v5h1.3v-1.6h.8a1.7 1.7 0 0 0 0-3.4H7Zm1.3 1.1h.7a.6.6 0 0 1 0 1.2h-.7v-1.2ZM11.4 13v5h1.5a2.5 2.5 0 0 0 0-5h-1.5Zm1.3 1.1h.2a1.4 1.4 0 0 1 0 2.8h-.2v-2.8ZM16 13v5h1.3v-2h1.5v-1.1h-1.5v-.8H19V13h-3Z"/></svg>';

  const secoes = {};
  for (const tipo of ['etiquetas', 'guias']) secoes[tipo] = montarSecao(tipo);

  function montarSecao(tipo) {
    const raiz = document.querySelector(`[data-secao="${tipo}"]`);
    const area = $('.area-upload', raiz);
    const input = $('input[type=file]', area);
    const lista = $('.lista-arquivos', raiz);
    const msg = $('.mensagem', raiz);
    const limpar = $('.limpar', raiz);
    const contagem = $('.contagem', raiz);

    input.addEventListener('change', () => {
      const arquivos = input.files ? [...input.files] : [];
      input.value = '';
      if (arquivos.length) adicionarArquivos(tipo, arquivos);
    });
    area.addEventListener('click', (e) => { if (estado.processando) e.preventDefault(); });
    area.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (!estado.processando) input.click(); }
    });
    area.addEventListener('dragenter', (e) => { e.preventDefault(); if (!estado.processando) area.classList.add('arrastando'); });
    area.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = estado.processando ? 'none' : 'copy';
      if (!estado.processando) area.classList.add('arrastando');
    });
    area.addEventListener('dragleave', (e) => { if (!area.contains(e.relatedTarget)) area.classList.remove('arrastando'); });
    area.addEventListener('drop', (e) => {
      e.preventDefault();
      area.classList.remove('arrastando');
      if (estado.processando) return;
      const arquivos = e.dataTransfer ? [...e.dataTransfer.files] : [];
      if (arquivos.length) adicionarArquivos(tipo, arquivos);
    });
    lista.addEventListener('click', (e) => {
      const b = e.target.closest('[data-remover]');
      if (b && !estado.processando) removerArquivo(tipo, Number(b.dataset.remover));
    });
    limpar.addEventListener('click', () => { if (!estado.processando) limparTipo(tipo); });
    return { raiz, area, input, lista, msg, limpar, contagem, timer: 0 };
  }

  function mensagem(tipo, texto) {
    const s = secoes[tipo];
    s.msg.textContent = texto;
    s.msg.hidden = false;
    clearTimeout(s.timer);
    s.timer = setTimeout(() => { s.msg.hidden = true; }, 7000);
  }

  // ── Arquivos guardados no navegador (IndexedDB): continuam na tela depois do F5 ──
  // Ficam só neste computador/navegador; saem ao clicar em × ou em "Limpar".
  const guardados = (() => {
    const NOME_BD = 'integrador-arquivos', LOJA = 'arquivos';
    let bd = null;
    const abrir = () => bd || (bd = new Promise((ok, falha) => {
      if (!window.indexedDB) { falha(new Error('IndexedDB indisponível')); return; }
      const req = indexedDB.open(NOME_BD, 1);
      req.onupgradeneeded = () => { req.result.createObjectStore(LOJA, { keyPath: 'id' }); };
      req.onsuccess = () => ok(req.result);
      req.onerror = () => falha(req.error);
    }));
    const transacao = async (modo, fn) => {
      const db = await abrir();
      return new Promise((ok, falha) => {
        const tx = db.transaction(LOJA, modo);
        const st = tx.objectStore(LOJA);
        const res = fn(st);
        tx.oncomplete = () => ok(res && 'result' in res ? res.result : undefined);
        tx.onerror = () => falha(tx.error);
        tx.onabort = () => falha(tx.error);
      });
    };
    const avisar = (e) => console.warn('Arquivos guardados no navegador:', e);
    const idDe = (tipo, chave) => `${tipo}|${chave}`;
    return {
      salvar(arq) {
        return transacao('readwrite', (st) => st.put({ id: idDe(arq.tipo, arq.chave), tipo: arq.tipo, ordem: Date.now() * 1000 + (arq.id % 1000), file: arq.file }))
          .catch((e) => { avisar(e); mensagem(arq.tipo, `“${arq.nome}” não pôde ser guardado no navegador — se apertar F5 ele terá de ser adicionado de novo.`); });
      },
      remover(arq) { return transacao('readwrite', (st) => st.delete(idDe(arq.tipo, arq.chave))).catch(avisar); },
      limpar(tipo) {
        return transacao('readwrite', (st) => {
          const req = st.openCursor();
          req.onsuccess = () => { const c = req.result; if (!c) return; if (c.value.tipo === tipo) c.delete(); c.continue(); };
        }).catch(avisar);
      },
      todos() { return transacao('readonly', (st) => st.getAll()).then((v) => v || []).catch((e) => { avisar(e); return []; }); },
    };
  })();

  async function restaurarArquivos() {
    const salvos = await guardados.todos();
    if (!salvos.length) return;
    salvos.sort((a, b) => a.ordem - b.ordem);
    for (const tipo of ['etiquetas', 'guias']) {
      const files = salvos.filter((s) => s.tipo === tipo && s.file).map((s) => s.file);
      if (files.length) {
        adicionarArquivos(tipo, files, true);
        mensagem(tipo, `${plural(files.length, 'arquivo restaurado', 'arquivos restaurados')} da última sessão.`);
      }
    }
  }

  function adicionarArquivos(tipo, arquivos, restaurando) {
    if (estado.processando) return;
    const outro = tipo === 'etiquetas' ? 'guias' : 'etiquetas';
    const recusados = [];
    let adicionados = 0;
    for (const file of arquivos) {
      const ehPdf = /\.pdf$/i.test(file.name) || file.type === 'application/pdf';
      if (!ehPdf) { recusados.push(`“${file.name}” não é PDF`); continue; }
      const chave = `${file.name}|${file.size}|${file.lastModified}`;
      if (estado[tipo].some((a) => a.chave === chave)) { recusados.push(`“${file.name}” já foi adicionado`); continue; }
      if (estado[outro].some((a) => a.chave === chave)) { recusados.push(`“${file.name}” já está em ${NOMES[outro]}`); continue; }
      const arq = { id: ++seq, tipo, file, chave, nome: file.name, tamanho: file.size, paginas: null, erro: null, doc: null, pronto: null, li: null, registros: null };
      estado[tipo].push(arq);
      secoes[tipo].lista.appendChild(criarItemLista(arq));
      arq.pronto = abrirArquivo(arq);
      if (!restaurando) guardados.salvar(arq);
      adicionados++;
    }
    if (recusados.length) mensagem(tipo, recusados.join(' · '));
    if (adicionados) { estado.memoria = null; invalidarResultado(); }
    atualizarSecao(tipo);
    atualizarBotao();
  }

  function criarItemLista(arq) {
    const li = document.createElement('li');
    li.className = 'arquivo';
    li.innerHTML = `${ICONE_PDF}<span class="arquivo-nome"></span><span class="arquivo-info"></span><button type="button" class="remover" aria-label="Remover arquivo" title="Remover">×</button>`;
    $('.arquivo-nome', li).textContent = arq.nome;
    $('.arquivo-nome', li).title = arq.nome;
    $('.remover', li).dataset.remover = String(arq.id);
    arq.li = li;
    atualizarItemLista(arq);
    return li;
  }
  function atualizarItemLista(arq) {
    if (!arq.li) return;
    const info = arq.erro ? arq.erro : arq.paginas == null ? 'lendo…' : plural(arq.paginas, 'página', 'páginas');
    $('.arquivo-info', arq.li).textContent = `${fmtTamanho(arq.tamanho)} · ${info}`;
    arq.li.classList.toggle('com-erro', !!arq.erro);
  }

  async function abrirArquivo(arq) {
    try {
      await bibliotecas;
      arq.doc = await abrirPdfjs(arq);
      arq.paginas = arq.doc.numPages;
      if (!arq.paginas) arq.erro = 'o PDF não tem páginas';
    } catch (e) {
      arq.erro = e instanceof ErroArquivo ? e.message : 'não foi possível abrir o PDF';
    }
    if (!estado[arq.tipo].includes(arq)) { // removido enquanto abria
      if (arq.doc) { try { await arq.doc.destroy(); } catch (_) { /* ignora */ } arq.doc = null; }
      return;
    }
    atualizarItemLista(arq);
    atualizarSecao(arq.tipo);
    atualizarBotao();
  }

  async function garantirDoc(arq) {
    if (arq.doc || arq.erro) return;
    try { arq.doc = await abrirPdfjs(arq); }
    catch (e) { arq.erro = e instanceof ErroArquivo ? e.message : 'não foi possível abrir o PDF'; atualizarItemLista(arq); }
  }

  function descartarArquivo(arq) {
    if (arq.doc) { const d = arq.doc; arq.doc = null; d.destroy().catch(() => {}); }
    if (arq.li) arq.li.remove();
    arq.li = null; arq.registros = null;
  }
  function removerArquivo(tipo, id) {
    const i = estado[tipo].findIndex((a) => a.id === id);
    if (i < 0) return;
    estado.memoria = null;
    guardados.remover(estado[tipo][i]);
    descartarArquivo(estado[tipo][i]);
    estado[tipo].splice(i, 1);
    invalidarResultado();
    atualizarSecao(tipo);
    atualizarBotao();
  }
  function limparTipo(tipo) {
    guardados.limpar(tipo);
    for (const a of estado[tipo]) descartarArquivo(a);
    estado[tipo] = [];
    estado.memoria = null;
    invalidarResultado();
    atualizarSecao(tipo);
    atualizarBotao();
  }

  function atualizarSecao(tipo) {
    const s = secoes[tipo];
    const arqs = estado[tipo];
    s.limpar.hidden = arqs.length === 0 || estado.processando;
    if (!arqs.length) { s.contagem.textContent = ''; return; }
    const paginas = arqs.reduce((acc, a) => acc + (a.erro ? 0 : a.paginas || 0), 0);
    const lendo = arqs.some((a) => a.paginas == null && !a.erro);
    s.contagem.textContent = `${plural(arqs.length, 'arquivo', 'arquivos')} · ${plural(paginas, 'página', 'páginas')}${lendo ? '…' : ''}`;
  }

  function atualizarBotao() {
    const valido = (t) => estado[t].some((a) => !a.erro);
    el.btnJuntar.disabled = estado.processando || !estado.pronto || !valido('etiquetas') || !valido('guias');
  }

  function definirModoProcessando(ativo) {
    estado.processando = ativo;
    for (const tipo of Object.keys(secoes)) {
      const s = secoes[tipo];
      s.area.setAttribute('aria-disabled', ativo ? 'true' : 'false');
      s.input.disabled = ativo;
      s.lista.querySelectorAll('.remover').forEach((b) => { b.disabled = ativo; });
      atualizarSecao(tipo);
    }
    $('.rotulo', el.btnJuntar).textContent = ativo ? 'Processando…' : 'Juntar etiquetas e guias de remessa';
    for (const r of document.querySelectorAll('input[name="modelo-impressao"]')) r.disabled = ativo;
    atualizarBotao();
  }

  // ── Progresso ──
  function criarProgresso() {
    el.progresso.hidden = false;
    let ini = 0, fim = 0, frac = 0, texto = 'Preparando…', agendado = false;
    const t0 = performance.now();
    const pintar = () => {
      agendado = false;
      const pct = Math.max(0, Math.min(100, (ini + (fim - ini) * frac) * 100));
      el.barraPreench.style.width = `${pct.toFixed(1)}%`;
      el.barra.setAttribute('aria-valuenow', String(Math.round(pct)));
      el.progPct.textContent = `${Math.floor(pct)}%`;
      let t = texto;
      const decorrido = (performance.now() - t0) / 1000;
      if (pct > 5 && pct < 99 && decorrido > 5) {
        const resta = (decorrido * (100 - pct)) / pct;
        if (resta > 15) t += ` · tempo restante: cerca de ${fmtTempo(resta)}`;
      }
      el.progTexto.textContent = t;
    };
    const agendar = () => { if (!agendado) { agendado = true; requestAnimationFrame(pintar); } };
    return {
      fase(a, b, txt) { ini = a; fim = b; frac = 0; if (txt) texto = txt; agendar(); },
      atualizar(f, txt) { frac = Math.max(0, Math.min(1, f)); if (txt) texto = txt; agendar(); },
      concluir() { ini = 1; fim = 1; frac = 1; texto = 'Concluído'; agendar(); },
    };
  }

  // ── Processamento principal ──
  // reler = true: "Ler de novo só os que deram erro" — mantém as leituras que deram
  // certo na execução anterior e relê, com leitura reforçada, só as que falharam.
  async function juntar(reler) {
    if (estado.processando || el.btnJuntar.disabled) return;
    reler = reler === true && !!estado.memoria;
    if (!reler) { estado.memoria = { leituras: new Map(), modelos: new Map() }; estado.manualGrupos = new Map(); }
    invalidarResultado();
    el.erroGeral.hidden = true;
    definirModoProcessando(true);
    const t0 = performance.now();
    const tempos = {};
    let marca = t0;
    const medir = (fase) => { const t = performance.now(); tempos[fase] = Math.round(t - marca); marca = t; };
    const prog = criarProgresso();
    const canvases = criarPoolCanvas();
    let arqTodos = [];
    try {
      await bibliotecas;
      // Faixas da barra proporcionais ao tempo medido de cada fase (a leitura domina).
      prog.fase(0, 0.01, 'Abrindo os arquivos…');
      await Promise.all([...estado.etiquetas, ...estado.guias].map((a) => a.pronto));
      const arqE = estado.etiquetas.filter((a) => !a.erro);
      const arqG = estado.guias.filter((a) => !a.erro);
      if (!arqE.length || !arqG.length) throw new ErroUsuario('Adicione ao menos um PDF válido de etiquetas e um de guias de remessa.');
      arqTodos = [...arqE, ...arqG];
      for (const a of arqTodos) await garantirDoc(a);
      const validos = arqTodos.filter((a) => a.doc);
      medir('abertura');

      // 1) Leitura: número do pedido, área ocupada, tamanhos de texto.
      const tarefas = [];
      for (const a of validos) {
        a.registros = new Array(a.paginas);
        for (let i = 0; i < a.paginas; i++) tarefas.push([a, i]);
      }
      // Intercala os arquivos para que os workers trabalhem ao mesmo tempo.
      tarefas.sort((x, y) => x[1] - y[1]);
      const total = tarefas.length;
      // Etiquetas em imagem pedem OCR (bem mais lento): reserva a parte certa da barra.
      const ocrPrevisto = await estimarPaginasOcr(arqE.filter((a) => a.doc));
      const estLeitura = total * 0.013;
      const estOcr = ocrPrevisto ? 5 + ocrPrevisto * 0.03 : 0;
      const fimLeitura = 0.01 + 0.91 * (estLeitura / (estLeitura + estOcr));
      const txtLeitura = (n) => `Lendo etiquetas e guias de remessa… ${fmtInt(n)} de ${fmtInt(total)} páginas`;
      prog.fase(0.01, fimLeitura, txtLeitura(0));
      await executarEmPool(tarefas, CONFIG.analise.concorrencia, async ([a, i]) => {
        a.registros[i] = await analisarPagina(a, i, canvases);
      }, (n) => prog.atualizar(n / total, txtLeitura(n)));
      canvases.liberar();
      // Páginas com várias etiquetas viram uma etiqueta por registro, na ordem da folha.
      for (const a of arqE) if (a.registros) a.registros = a.registros.flatMap((r) => (r && r.partes) || [r]);
      medir('leitura');

      // 1b) Etiquetas em imagem (sem texto): número do pedido e CEP por OCR.
      const paraOcr = [];
      for (const a of arqE) for (const r of a.registros || []) if (r && !r.erro && !r.vazia && r.semTexto && !r.pedidos.length) paraOcr.push(r);
      if (paraOcr.length) {
        // Pedidos das guias (com os CEPs de cada uma): conferência das leituras da imagem.
        const cepsPorPedido = new Map();
        for (const a of arqG) for (const r of a.registros || []) {
          if (!r || r.erro || r.pedidos.length !== 1) continue;
          const s = cepsPorPedido.get(r.pedidos[0]) || new Set();
          for (const c of r.ceps) s.add(c);
          cepsPorPedido.set(r.pedidos[0], s);
        }
        const txtOcr = (n) => `Lendo ${reler ? 'de novo, com leitura reforçada, ' : ''}o número do pedido nas etiquetas em imagem… ${fmtInt(n)} de ${fmtInt(paraOcr.length)}`;
        prog.fase(fimLeitura, 0.92, 'Preparando o leitor de imagem (OCR)…');
        await lerEtiquetasPorOcr(paraOcr, cepsPorPedido, (n) => prog.atualizar(n / paraOcr.length, txtOcr(n)), {
          memoria: estado.memoria, reler,
          aoReforcar: (n, t) => prog.atualizar(1, `Leitura reforçada das etiquetas que não foram lidas… ${fmtInt(n)} de ${fmtInt(t)}`),
        });
        medir('ocr');
      }

      // 2) Códigos de barras e QR Codes (amostras por modelo de etiqueta).
      prog.fase(0.92, 0.93, 'Medindo códigos de barras e QR Codes…');
      const modelos = await medirModelos(arqE.filter((a) => a.doc), (f) => prog.atualizar(f));
      medir('codigos');

      for (const a of validos) { const d = a.doc; a.doc = null; try { await d.destroy(); } catch (_) { /* ignora */ } }

      // 3) Associação por número de pedido + layout.
      prog.fase(0.93, 0.935, 'Associando etiquetas e guias pelo número do pedido…');
      await pausa();
      const assoc = associar(arqE.filter((a) => a.registros), arqG.filter((a) => a.registros), modelos, modeloImpressao());
      medir('associacao');

      let bytes = null, incluidos = [];
      if (assoc.pares.length) {
        // 4) Composição vetorial.
        const txtMontagem = (n) => `Montando as páginas… ${fmtInt(n)} de ${fmtInt(assoc.pares.length)}`;
        prog.fase(0.935, 0.97, txtMontagem(0));
        const comp = await semLimitacaoDeTimer(() => compor(assoc.pares, assoc.problemas, (f, n) => prog.atualizar(f, txtMontagem(n))));
        incluidos = comp.incluidos;
        medir('montagem');
        // 5) Arquivo final.
        if (incluidos.length) {
          prog.fase(0.97, 0.99, 'Gerando o arquivo PDF…');
          bytes = await semLimitacaoDeTimer(() => gerarBytes(comp.saida, (f) => prog.atualizar(f)));
          medir('gravacao');
        }
      }
      for (const a of arqTodos) a.registros = null;
      prog.concluir();
      await mostrarResultado({ bytes, incluidos, problemas: assoc.problemas, avisos: assoc.avisos, segundos: (performance.now() - t0) / 1000 });
      if (bytes) {
        try { registrarHistorico(incluidos, assoc.problemas, reler); } catch (e) { console.warn('Histórico:', e); }
      }
      medir('previa');
      if (estado.resultado) estado.resultado.tempos = tempos;
      console.info('Integrador — tempos por fase (ms):', tempos);
    } catch (e) {
      console.error(e);
      el.erroGeral.textContent = e instanceof ErroUsuario ? e.message : `Não foi possível concluir o processamento: ${e && e.message ? e.message : e}.`;
      el.erroGeral.hidden = false;
    } finally {
      canvases.liberar();
      for (const a of arqTodos) a.registros = null;
      el.progresso.hidden = true;
      definirModoProcessando(false);
    }
  }

  function nomeSaida(n) {
    const d = new Date();
    const p = (x) => String(x).padStart(2, '0');
    return `etiquetas-e-guias_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}h${p(d.getMinutes())}_${n}-pedidos.pdf`;
  }

  async function mostrarResultado({ bytes, incluidos, problemas, avisos, segundos }) {
    // Uma entrada por página do PDF final (o pedido em páginas seguidas ocupa 2 ou mais).
    const paginas = [];
    for (const p of incluidos) {
      const n = p.layout.folhas.length;
      p.layout.folhas.forEach((_, j) => paginas.push({
        pedido: p.pedido,
        parte: n === 1 ? '' : j === 0 ? 'etiqueta' : n === 2 ? 'guia' : `guia ${j}/${n - 1}`,
        medidas: p.layout.medidas,
      }));
    }
    const r = {
      paginas, pedidos: incluidos.length,
      problemas, avisos, url: null, nome: null, doc: null, observador: null, tamanho: 0,
      blob: null, fonte: null, infoPedidos: infoDosPedidos(incluidos), atribuicao: new Map(),
      impressao: new Map(), selecionados: new Set(), filtro: null,
    };
    if (bytes) {
      const blob = new Blob([bytes], { type: 'application/pdf' });
      r.blob = blob;   // os bytes vão para o leitor da pré-visualização; o Blob fica para os grupos
      r.url = URL.createObjectURL(blob);
      r.nome = nomeSaida(incluidos.length);
      r.tamanho = blob.size;
      try { r.doc = await pdfjs.getDocument(opcoesPdfjs(bytes)).promise; } catch (e) { console.warn('Pré-visualização indisponível:', e); }
    }
    estado.resultado = r;

    const n = r.pedidos;
    const nPag = r.paginas.length;
    el.resumo.innerHTML = '';
    if (n) {
      const forte = document.createElement('strong');
      forte.textContent = `${plural(n, 'pedido pronto', 'pedidos prontos')}`;
      const separados = incluidos.filter((p) => p.layout.folhas.length > 1).length;
      const destaque = incluidos.some((p) => p.layout.modo === 'destaque');
      const como = !separados
        ? destaque
          ? 'cada uma com a etiqueta em destaque e, embaixo, o ID do pedido e os produtos da guia de remessa (declaração de conteúdo)'
          : 'cada uma com a etiqueta (em cima) e a guia de remessa (embaixo) do mesmo pedido, deitadas'
        : separados === n
          ? 'a etiqueta de cada pedido seguida da guia de remessa do mesmo pedido na página seguinte'
          : `etiqueta e guia na mesma página, ou em páginas seguidas em ${plural(separados, 'pedido', 'pedidos')} cuja etiqueta não pode ser reduzida`;
      el.resumo.append(forte, ` — ${plural(nPag, 'página', 'páginas')} de 100 × 150 mm, ${como} (${fmtTamanho(r.tamanho)}, ${fmtTempo(segundos)}).`);
    } else {
      const forte = document.createElement('strong');
      forte.textContent = 'Nenhum pedido pôde ser juntado.';
      el.resumo.append(forte);
    }
    if (problemas.length) {
      const alerta = document.createElement('span');
      alerta.className = 'alerta';
      alerta.textContent = `${plural(problemas.length, 'item não foi incluído', 'itens não foram incluídos')} — veja os detalhes abaixo.`;
      el.resumo.append(alerta);
    }
    el.btnBaixar.hidden = !r.url;
    el.btnReler.hidden = !(problemas.length && estado.memoria);
    el.dica.hidden = !r.url;
    renderizarProblemas(problemas, avisos);
    el.blocoPrevia.hidden = !r.doc;
    if (r.doc) montarPrevia(r);
    atualizarGruposResultado();
    el.resultado.hidden = false;
    el.resultado.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function invalidarResultado() {
    const r = estado.resultado;
    el.resultado.hidden = true;
    if (!r) return;
    estado.resultado = null;
    fecharAmpliacao();
    if (r.observador) r.observador.disconnect();
    if (r.url) URL.revokeObjectURL(r.url);
    if (r.doc) r.doc.destroy().catch(() => {});
    el.previa.innerHTML = '';
    el.problemas.innerHTML = '';
    r.blob = null; r.fonte = null;
    el.gruposRes.hidden = true;
    el.gruposLista.innerHTML = '';
    el.filtroPrevia.hidden = true;
  }

  function baixar() {
    const r = estado.resultado;
    if (!r || !r.url) return;
    const a = document.createElement('a');
    a.href = r.url; a.download = r.nome;
    document.body.appendChild(a); a.click(); a.remove();
  }

  // ── Problemas e avisos ──
  function renderizarProblemas(problemas, avisos) {
    el.problemas.innerHTML = '';
    if (problemas.length) {
      el.problemas.append(blocoLista('erro', `Não incluídos no PDF (${fmtInt(problemas.length)})`, problemas, problemas.length <= 30));
    }
    if (avisos.length) {
      el.problemas.append(blocoLista('aviso', `Avisos (${fmtInt(avisos.length)})`, avisos, !problemas.length && avisos.length <= 10));
    }
  }
  function blocoLista(tipo, titulo, itens, aberto) {
    const d = document.createElement('details');
    d.className = `bloco ${tipo}`;
    d.open = aberto;
    const s = document.createElement('summary');
    s.textContent = titulo;
    const ul = document.createElement('ul');
    for (const it of itens) {
      const li = document.createElement('li');
      if (it.pedido) { const b = document.createElement('strong'); b.textContent = it.pedido; li.append(b, ' — '); }
      li.append(it.motivo);
      if (it.detalhes) {
        const dt = document.createElement('span');
        dt.className = 'detalhes';
        for (const [rotulo, valor, vazio] of [['Loja', it.detalhes.loja, 'não identificada'], ['Lote', it.detalhes.lote, 'não identificado']]) {
          const tag = document.createElement('span');
          tag.className = valor ? 'tag' : 'tag vazia';
          tag.textContent = `${rotulo}: ${valor || vazio}`;
          dt.append(tag);
        }
        li.append(dt);
      }
      if (it.locais && it.locais.length) {
        const sp = document.createElement('span');
        sp.className = 'local';
        sp.textContent = it.locais.join('  ·  ');
        li.append(sp);
      }
      ul.append(li);
    }
    d.append(s, ul);
    if (tipo === 'erro' && itens.length) {
      const bt = document.createElement('button');
      bt.type = 'button';
      bt.className = 'baixar-log';
      bt.textContent = 'Baixar log de erros (.txt)';
      bt.addEventListener('click', () => baixarLogErros(itens));
      d.append(bt);
    }
    return d;
  }
  function baixarLogErros(itens) {
    const agora = new Date();
    const dois = (n) => String(n).padStart(2, '0');
    const carimbo = `${agora.getFullYear()}-${dois(agora.getMonth() + 1)}-${dois(agora.getDate())}_${dois(agora.getHours())}h${dois(agora.getMinutes())}`;
    const linhas = [
      'LOG DE ERROS — Integrador de Etiquetas',
      `Gerado em: ${agora.toLocaleString('pt-BR')}`,
      `Não incluídos no PDF: ${itens.length}`,
      '',
    ];
    itens.forEach((it, i) => {
      linhas.push(`#${i + 1}`);
      linhas.push(`  Pedido: ${it.pedido || '(não identificado)'}`);
      linhas.push(`  Loja:   ${(it.detalhes && it.detalhes.loja) || 'não identificada'}`);
      linhas.push(`  Lote:   ${(it.detalhes && it.detalhes.lote) || 'não identificado'}`);
      linhas.push(`  Erro:   ${it.motivo}`);
      if (it.locais && it.locais.length) linhas.push(`  Local:  ${it.locais.join('  |  ')}`);
      linhas.push('');
    });
    const blob = new Blob(['﻿' + linhas.join('\r\n')], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `log-erros_${carimbo}.txt`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  // ── Pré-visualização (renderização apenas para a tela) ──
  function montarPrevia(r) {
    el.previa.innerHTML = '';
    const frag = document.createDocumentFragment();
    r.paginas.forEach((p, i) => {
      const fig = document.createElement('figure');
      fig.className = 'pv';
      fig.dataset.indice = String(i);
      const folha = document.createElement('button');
      folha.type = 'button';
      folha.className = 'pv-folha';
      folha.setAttribute('aria-label', `Ampliar a página ${i + 1}, pedido ${p.pedido}${p.parte ? ` (${p.parte})` : ''}`);
      const cap = document.createElement('figcaption');
      const num = document.createElement('span');
      num.className = 'pv-num';
      num.textContent = String(i + 1);
      cap.append(num, p.parte ? `${p.pedido} · ${p.parte}` : p.pedido);
      const grp = document.createElement('span');
      grp.className = 'pv-grupo';
      grp.hidden = true;
      fig.append(folha, cap, grp);
      frag.append(fig);
    });
    el.previa.append(frag);

    const pendentes = new Map();
    let ativos = 0;
    const processar = () => {
      while (ativos < 2 && pendentes.size) {
        const [fig, i] = pendentes.entries().next().value;
        pendentes.delete(fig);
        ativos++;
        renderizarMiniatura(r, fig, i).catch(() => { fig.dataset.estado = ''; }).finally(() => { ativos--; processar(); });
      }
    };
    r.observador = new IntersectionObserver((entradas) => {
      for (const en of entradas) {
        const fig = en.target;
        if (en.isIntersecting) {
          if (!fig.dataset.estado) { pendentes.set(fig, Number(fig.dataset.indice)); processar(); }
        } else {
          pendentes.delete(fig);
          if (fig.dataset.estado) {
            fig.dataset.estado = '';
            const c = $('canvas', fig);
            if (c) { c.width = 0; c.height = 0; c.remove(); }
          }
        }
      }
    }, { rootMargin: '700px 0px' });
    el.previa.querySelectorAll('.pv').forEach((f) => r.observador.observe(f));
  }

  async function renderizarMiniatura(r, fig, i) {
    fig.dataset.estado = 'carregando';
    const folha = $('.pv-folha', fig);
    const page = await r.doc.getPage(i + 1);
    const vp1 = page.getViewport({ scale: 1 });
    const largura = folha.clientWidth || 160;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const vp = page.getViewport({ scale: (largura * dpr) / vp1.width });
    const cv = document.createElement('canvas');
    cv.width = Math.round(vp.width);
    cv.height = Math.round(vp.height);
    // intent 'print': mostra exatamente o que vai para a impressora e não depende de
    // requestAnimationFrame (que para quando a aba fica em segundo plano).
    await page.render({ canvasContext: cv.getContext('2d'), viewport: vp, intent: 'print' }).promise;
    if (fig.dataset.estado !== 'carregando' || estado.resultado !== r) { cv.width = 0; cv.height = 0; return; }
    folha.replaceChildren(cv);
    fig.dataset.estado = 'ok';
  }

  // ── Ampliação ──
  let ampIndice = -1, ampSeq = 0;
  async function abrirAmpliacao(i) {
    const r = estado.resultado;
    if (!r || !r.doc || !r.paginas.length) return;
    ampIndice = Math.max(0, Math.min(r.paginas.length - 1, i));
    const minha = ++ampSeq;
    el.amp.hidden = false;
    document.body.classList.add('sem-rolagem');
    el.ampTitulo.textContent = `Página ${fmtInt(ampIndice + 1)} de ${fmtInt(r.paginas.length)} · pedido ${r.paginas[ampIndice].pedido}${r.paginas[ampIndice].parte ? ` · ${r.paginas[ampIndice].parte}` : ''}`;
    prepararGrupoAmpliacao(r, r.paginas[ampIndice].pedido);
    const page = await r.doc.getPage(ampIndice + 1);
    if (minha !== ampSeq) return;
    const vp1 = page.getViewport({ scale: 1 });
    const disponivelA = Math.max(200, el.ampCorpo.clientHeight - 28);
    const disponivelL = Math.max(150, el.ampCorpo.clientWidth - 32);
    const escCss = Math.min(disponivelA / vp1.height, disponivelL / vp1.width);
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const vp = page.getViewport({ scale: escCss * dpr });
    const cv = document.createElement('canvas');
    cv.width = Math.round(vp.width);
    cv.height = Math.round(vp.height);
    cv.style.width = `${Math.round(vp1.width * escCss)}px`;
    cv.style.height = `${Math.round(vp1.height * escCss)}px`;
    await page.render({ canvasContext: cv.getContext('2d'), viewport: vp, intent: 'print' }).promise;
    if (minha !== ampSeq || el.amp.hidden) { cv.width = 0; cv.height = 0; return; }
    const antigo = $('canvas', el.ampCorpo);
    if (antigo) { antigo.width = 0; antigo.height = 0; }
    el.ampCorpo.replaceChildren(cv);
  }
  function fecharAmpliacao() {
    if (el.amp.hidden) return;
    ampSeq++;
    el.amp.hidden = true;
    document.body.classList.remove('sem-rolagem');
    const c = $('canvas', el.ampCorpo);
    if (c) { c.width = 0; c.height = 0; }
    el.ampCorpo.replaceChildren();
    const fig = el.previa.querySelector(`.pv[data-indice="${ampIndice}"] .pv-folha`);
    if (fig) fig.focus({ preventScroll: true });
  }

  // ── Modelo de impressão (escolha guardada neste navegador) ──
  const radiosModelo = [...document.querySelectorAll('input[name="modelo-impressao"]')];
  function modeloImpressao() {
    const r = radiosModelo.find((x) => x.checked);
    return r ? r.value : 'destaque';
  }
  try {
    const salvo = localStorage.getItem('integrador.modeloImpressao');
    const r = radiosModelo.find((x) => x.value === salvo);
    if (r) r.checked = true;
  } catch (_) { /* sem armazenamento local */ }
  for (const r of radiosModelo) {
    r.addEventListener('change', () => {
      try { localStorage.setItem('integrador.modeloImpressao', modeloImpressao()); } catch (_) { /* ignora */ }
      // Já há resultado: monta de novo no modelo escolhido, reaproveitando as leituras.
      if (estado.resultado && estado.memoria && !estado.processando) juntar(true);
    });
  }

  // ═══════════════════════════ Grupos de etiquetas por produto ═══════════════════════════
  // Grupos cadastrados pelo usuário (guardados neste navegador). Cada pedido vai para o
  // grupo cujas palavras-chave aparecem no nome do produto da guia, ou cujo SKU bate.
  // Só reorganiza as páginas já montadas: o par etiqueta + guia de cada pedido não muda,
  // e cada pedido fica em exatamente um grupo (nada se perde nem se duplica).
  const GRUPO_DEMAIS = '__demais', GRUPO_MISTOS = '__mistos';
  const NOME_DEMAIS = 'Demais Produtos', NOME_MISTOS = 'Pedidos Mistos';
  const CHAVE_GRUPOS = 'integrador.gruposEtiquetas';

  const listaDeTermos = (s) => String(s || '').split(/[\n,;]+/).map((x) => x.trim()).filter(Boolean);
  function carregarGrupos() {
    try {
      const v = JSON.parse(localStorage.getItem(CHAVE_GRUPOS) || '[]');
      if (!Array.isArray(v)) return [];
      return v.filter((g) => g && g.id && g.nome).map((g) => ({
        id: String(g.id), nome: String(g.nome).slice(0, 60),
        palavras: (Array.isArray(g.palavras) ? g.palavras : []).map(String).filter(Boolean),
        skus: (Array.isArray(g.skus) ? g.skus : []).map(String).filter(Boolean),
        prioridade: Math.max(1, Math.round(Number(g.prioridade)) || 1),
        ativo: g.ativo !== false,
      }));
    } catch (_) { return []; }
  }
  let gruposCfg = carregarGrupos();
  function salvarGrupos() {
    try { localStorage.setItem(CHAVE_GRUPOS, JSON.stringify(gruposCfg)); } catch (_) { /* sem armazenamento local */ }
  }

  // ── Comparação de nomes: sem maiúsculas, acentos nem plural ──
  const semAcento = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  function radical(t) {
    if (/^\d/.test(t) || t.length <= 3) return t;
    if (/[oa]es$/.test(t) && t.length > 4) return `${t.slice(0, -3)}ao`;     // cartões → cartao
    if (/[aeou]is$/.test(t) && t.length > 4) return `${t.slice(0, -2)}l`;    // animais → animal
    if (/ns$/.test(t)) return `${t.slice(0, -2)}m`;                           // bombons → bombom
    if (/[rz]es$/.test(t) && t.length > 4) return t.slice(0, -2);            // cores → cor
    if (/[^s]s$/.test(t)) return t.slice(0, -1);                               // tapetes → tapete
    return t;
  }
  const termos = (s) => semAcento(s).replace(/&/g, ' e ').split(/[^a-z0-9]+/).filter(Boolean).map(radical);
  // Todas as palavras da palavra-chave precisam estar no nome do produto, em qualquer
  // posição (o resto — kit, tamanho, cor, modelo — não importa). Palavra-chave com 4+
  // letras também vale como começo de palavra ("higien" pega "higiênico").
  const temTermo = (lista, k) => lista.some((p) => p === k || (k.length >= 4 && !/^\d/.test(k) && p.startsWith(k)));
  // Palavras que não identificam o produto (ligação, embalagem, quantidade, animal).
  const PALAVRAS_FRACAS = new Set(('a o e de da do das dos para p com sem em por no na ao um uma kit pacote unidade un und '
    + 'pet cachorro cao cachorrinho gato filhote animal tamanho cor modelo novo grande medio pequeno').split(' '));
  const termosFortes = (ts) => [...new Set(ts.filter((t) => t.length > 1 && !/^\d/.test(t) && !PALAVRAS_FRACAS.has(t)))];
  function casaPalavra(chave, termosProduto) {
    const ks = termos(chave);
    if (!ks.length) return false;
    if (ks.every((k) => temTermo(termosProduto, k))) return true;
    // Nome completo de produto colado como palavra-chave (ex.: o título do seu catálogo,
    // que na Amazon vem escrito de outro jeito): vale pelo tipo do produto — as duas
    // primeiras palavras que identificam o produto (ex.: "tapete higiênico") — ou pela
    // semelhança (a primeira delas presente e a maior parte das outras coincidindo).
    const kf = termosFortes(ks);
    if (kf.length < 3) return false;
    const pf = termosFortes(termosProduto);
    if (!pf.length || !temTermo(pf, kf[0])) return false;
    if (temTermo(pf, kf[1])) return true;
    const comuns = kf.filter((k) => temTermo(pf, k)).length;
    return comuns >= 2 && comuns / Math.min(kf.length, pf.length) >= 0.6;
  }
  const normSku = (s) => semAcento(s).replace(/\s+/g, '');
  function casaSku(cadastrado, sku) {
    const c = normSku(cadastrado);
    if (!c || !sku) return false;
    return c.endsWith('*') ? c.length > 1 && sku.startsWith(c.slice(0, -1)) : sku === c;
  }
  function grupoDoItem(item, ativos) {
    const tp = termos(item.descricao);
    const sku = normSku(item.sku);
    for (const g of ativos) {   // já em ordem de prioridade
      if (g.skus.some((s) => casaSku(s, sku)) || g.palavras.some((p) => casaPalavra(p, tp))) return g.id;
    }
    return GRUPO_DEMAIS;
  }
  function classificarPedido(itens, ativos) {
    if (!itens || !itens.length) return GRUPO_DEMAIS;
    const ids = new Set(itens.map((it) => grupoDoItem(it, ativos)));
    return ids.size === 1 ? [...ids][0] : GRUPO_MISTOS;
  }
  const gruposAtivos = () => gruposCfg
    .map((g, i) => ({ g, i })).filter((x) => x.g.ativo)
    .sort((a, b) => a.g.prioridade - b.g.prioridade || a.i - b.i).map((x) => x.g);

  // Pedidos do resultado, na ordem das etiquetas, com as páginas de cada um no PDF.
  function infoDosPedidos(incluidos) {
    const mapa = new Map();
    let pg = 0;
    for (const p of incluidos) {
      let inf = mapa.get(p.pedido);
      if (!inf) {
        const itens = p.guias.flatMap((g) => g.itens || []);
        inf = { pedido: p.pedido, paginas: [], etiquetas: 0, itens: itens.length ? itens : null };
        mapa.set(p.pedido, inf);
      }
      inf.etiquetas++;
      for (let j = 0; j < p.layout.folhas.length; j++) inf.paginas.push(pg++);
    }
    return mapa;
  }

  // Grupos do resultado atual: os cadastrados (ativos), depois Pedidos Mistos e Demais Produtos.
  function montarGrupos(r) {
    const ativos = gruposAtivos();
    const validos = new Set([GRUPO_DEMAIS, GRUPO_MISTOS, ...ativos.map((g) => g.id)]);
    const lista = [...ativos.map((g) => ({ id: g.id, nome: g.nome })), { id: GRUPO_MISTOS, nome: NOME_MISTOS }, { id: GRUPO_DEMAIS, nome: NOME_DEMAIS }];
    const porId = new Map(lista.map((g) => [g.id, Object.assign(g, { pedidos: [], paginas: [], etiquetas: 0, produtos: 0, semProdutos: 0, manuais: 0 })]));
    r.atribuicao = new Map();
    for (const inf of r.infoPedidos.values()) {
      const manual = estado.manualGrupos.get(inf.pedido);
      const id = manual && validos.has(manual) ? manual : classificarPedido(inf.itens, ativos);
      r.atribuicao.set(inf.pedido, id);
      const g = porId.get(id);
      g.pedidos.push(inf);
      g.paginas.push(...inf.paginas);
      g.etiquetas += inf.etiquetas;
      if (inf.itens) g.produtos += inf.itens.reduce((s, it) => s + (it.quantidade || 0), 0);
      else g.semProdutos++;
      if (manual && validos.has(manual)) g.manuais++;
    }
    for (const g of lista) { g.paginas.sort((a, b) => a - b); g.assinatura = g.pedidos.map((x) => x.pedido).join(','); }
    r.grupos = lista;
    return lista;
  }

  const agrupamentoAtivo = (r) => !!(r && r.url && r.infoPedidos.size && gruposCfg.some((g) => g.ativo));

  function atualizarGruposResultado() {
    const r = estado.resultado;
    if (!agrupamentoAtivo(r)) {
      el.gruposRes.hidden = true;
      if (r) { r.grupos = null; r.filtro = null; aplicarFiltroPrevia(r); atualizarLegendasGrupo(r); }
      return;
    }
    montarGrupos(r);
    for (const id of [...r.selecionados]) if (!r.grupos.some((g) => g.id === id && g.paginas.length)) r.selecionados.delete(id);
    if (r.filtro) {
      const g = r.grupos.find((x) => x.id === r.filtro.grupo);
      r.filtro = g ? { grupo: g.id, nome: g.nome, paginas: new Set(g.paginas) } : null;
    }
    renderizarGruposResultado(r);
    aplicarFiltroPrevia(r);
    atualizarLegendasGrupo(r);
    el.gruposRes.hidden = false;
  }

  const horaCurta = (d) => `${String(d.getHours()).padStart(2, '0')}h${String(d.getMinutes()).padStart(2, '0')}`;
  function textoStatus(r, g) {
    const s = r.impressao.get(g.id);
    if (!s) return { texto: 'Não impresso', classe: '' };
    if (s.assinatura !== g.assinatura) return { texto: `Mudou depois ${s.tipo === 'baixado' ? 'do download' : 'da impressão'} (${horaCurta(s.quando)})`, classe: 'alterado' };
    return { texto: `${s.tipo === 'baixado' ? 'Baixado' : 'Enviado para impressão'} às ${horaCurta(s.quando)}`, classe: 'feito' };
  }

  function renderizarGruposResultado(r) {
    el.gruposLista.innerHTML = '';
    const frag = document.createDocumentFragment();
    for (const g of r.grupos) {
      // Pedidos Mistos e Demais Produtos vazios não ocupam espaço.
      if (!g.pedidos.length && (g.id === GRUPO_MISTOS || g.id === GRUPO_DEMAIS)) continue;
      const vazio = !g.pedidos.length;
      const card = document.createElement('div');
      card.className = `grupo-card${vazio ? ' vazio' : ''}${g.id === GRUPO_MISTOS || g.id === GRUPO_DEMAIS ? ' padrao' : ''}`;
      card.dataset.grupo = g.id;
      const sel = document.createElement('label');
      sel.className = 'grupo-sel';
      const cb = document.createElement('input');
      cb.type = 'checkbox'; cb.dataset.selecionar = g.id; cb.disabled = vazio; cb.checked = r.selecionados.has(g.id);
      cb.setAttribute('aria-label', `Selecionar o grupo ${g.nome}`);
      sel.append(cb);
      const info = document.createElement('div');
      info.className = 'grupo-info';
      const nome = document.createElement('strong');
      nome.textContent = g.nome;
      const nums = document.createElement('span');
      nums.className = 'grupo-nums';
      let t = `${plural(g.pedidos.length, 'pedido', 'pedidos')} · ${plural(g.etiquetas, 'etiqueta', 'etiquetas')} · ${plural(g.produtos, 'produto', 'produtos')}`;
      if (g.semProdutos) t += ` (${plural(g.semProdutos, 'pedido', 'pedidos')} sem produtos lidos na guia)`;
      if (g.manuais) t += ` · ${plural(g.manuais, 'movido', 'movidos')} à mão`;
      nums.textContent = t;
      const st = textoStatus(r, g);
      const status = document.createElement('span');
      status.className = `grupo-status ${st.classe}`;
      status.textContent = vazio ? 'Nenhum pedido neste lote' : st.texto;
      info.append(nome, nums, status);
      // Produtos do grupo (nome como vem na guia): ajuda a conferir e a escolher palavras-chave.
      const prods = new Map();
      for (const inf of g.pedidos) for (const it of inf.itens || []) prods.set(it.descricao, (prods.get(it.descricao) || 0) + (it.quantidade || 0));
      if (prods.size) {
        const det = document.createElement('details');
        det.className = 'grupo-produtos';
        const sm = document.createElement('summary');
        sm.textContent = `Ver os produtos (${fmtInt(prods.size)})`;
        const ul = document.createElement('ul');
        for (const [d, q] of [...prods].sort((a, b) => b[1] - a[1])) {
          const li = document.createElement('li');
          li.textContent = `${fmtInt(q)} × ${d}`;
          ul.append(li);
        }
        det.append(sm, ul);
        info.append(det);
      }
      const acoes = document.createElement('div');
      acoes.className = 'grupo-acoes';
      for (const [acao, rotulo] of [['ver', 'Ver etiquetas'], ['imprimir', 'Imprimir'], ['baixar', 'Baixar PDF']]) {
        const b = document.createElement('button');
        b.type = 'button'; b.className = `botao ${acao === 'imprimir' ? 'primario' : 'secundario'} pequeno`;
        b.dataset.acaoGrupo = acao; b.dataset.grupo = g.id; b.disabled = vazio;
        b.textContent = rotulo;
        acoes.append(b);
      }
      card.append(sel, info, acoes);
      frag.append(card);
    }
    el.gruposLista.append(frag);
    atualizarBotoesSelecao(r);
  }

  function atualizarBotoesSelecao(r) {
    const n = r.selecionados.size;
    el.btnImprimirSel.disabled = el.btnBaixarSel.disabled = !n;
    el.btnImprimirSel.textContent = n ? `Imprimir selecionados (${n})` : 'Imprimir selecionados';
    el.btnBaixarSel.textContent = n ? `Baixar selecionados (${n})` : 'Baixar selecionados';
  }

  // ── Pré-visualização filtrada por grupo e legendas ──
  function aplicarFiltroPrevia(r) {
    const f = r.filtro;
    el.previa.querySelectorAll('.pv').forEach((fig) => { fig.hidden = !!f && !f.paginas.has(Number(fig.dataset.indice)); });
    el.filtroPrevia.hidden = !f;
    if (f) $('span', el.filtroPrevia).textContent = `Mostrando só o grupo “${f.nome}” — ${plural(f.paginas.size, 'página', 'páginas')}`;
  }
  function atualizarLegendasGrupo(r) {
    const nomes = new Map((r.grupos || []).map((g) => [g.id, g.nome]));
    el.previa.querySelectorAll('.pv').forEach((fig) => {
      const sp = $('.pv-grupo', fig);
      if (!sp) return;
      const p = r.paginas[Number(fig.dataset.indice)];
      const nome = r.grupos && p ? nomes.get(r.atribuicao.get(p.pedido)) : '';
      sp.hidden = !nome;
      sp.textContent = nome || '';
    });
  }
  function passoAmpliacao(d) {
    const r = estado.resultado;
    if (!r) return;
    let i = ampIndice + d;
    if (r.filtro) while (i >= 0 && i < r.paginas.length && !r.filtro.paginas.has(i)) i += d;
    if (i < 0 || i >= r.paginas.length) return;
    abrirAmpliacao(i);
  }

  // ── Mudar um pedido de grupo (na ampliação) ──
  function prepararGrupoAmpliacao(r, pedido) {
    const ativo = !!r.grupos;
    el.ampGrupoRotulo.hidden = !ativo;
    if (!ativo) return;
    el.ampGrupo.innerHTML = '';
    for (const g of r.grupos) {
      const o = document.createElement('option');
      o.value = g.id; o.textContent = g.nome;
      el.ampGrupo.append(o);
    }
    el.ampGrupo.value = r.atribuicao.get(pedido) || GRUPO_DEMAIS;
    el.ampGrupo.dataset.pedido = pedido;
  }
  el.ampGrupo.addEventListener('change', () => {
    const r = estado.resultado;
    const pedido = el.ampGrupo.dataset.pedido;
    if (!r || !r.grupos || !pedido) return;
    estado.manualGrupos.set(pedido, el.ampGrupo.value);
    atualizarGruposResultado();
  });

  // ── PDFs por grupo (cópia das páginas já montadas — o conteúdo não é refeito) ──
  async function pdfDasPaginas(r, paginas, titulo) {
    if (paginas.length === r.paginas.length && paginas.every((p, i) => p === i)) return r.blob;
    if (!r.fonte) r.fonte = await L.PDFDocument.load(new Uint8Array(await r.blob.arrayBuffer()), { updateMetadata: false });
    const saida = await L.PDFDocument.create();
    const agora = new Date();
    saida.setTitle(titulo);
    saida.setCreator('Integrador de Etiquetas e Guias de Remessa');
    saida.setProducer('pdf-lib');
    saida.setCreationDate(agora);
    saida.setModificationDate(agora);
    try {
      const pref = saida.catalog.getOrCreateViewerPreferences();
      pref.setPrintScaling(L.PrintScaling.None);
      pref.setPickTrayByPDFSize(true);
    } catch (_) { /* opcional */ }
    const copias = await saida.copyPages(r.fonte, paginas);
    for (const pg of copias) saida.addPage(pg);
    return new Blob([await saida.save({ useObjectStreams: false })], { type: 'application/pdf' });
  }

  const slug = (s) => semAcento(s).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'grupo';
  function nomeArquivoGrupo(nome, nPedidos) {
    const d = new Date();
    const p = (x) => String(x).padStart(2, '0');
    return `etiquetas_${slug(nome)}_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}h${p(d.getMinutes())}_${nPedidos}-pedidos.pdf`;
  }

  function baixarBlob(blob, nome) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = nome;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  // Impressão: abre o PDF num quadro invisível e chama a janela de impressão do navegador.
  let quadroImpressao = null, urlImpressao = null;
  function imprimirBlob(blob) {
    if (quadroImpressao) quadroImpressao.remove();
    if (urlImpressao) URL.revokeObjectURL(urlImpressao);
    urlImpressao = URL.createObjectURL(blob);
    const url = urlImpressao;
    const f = document.createElement('iframe');
    f.className = 'quadro-impressao';
    f.setAttribute('aria-hidden', 'true');
    f.tabIndex = -1;
    f.title = 'Impressão';
    f.addEventListener('load', () => {
      setTimeout(() => {
        try { f.contentWindow.focus(); f.contentWindow.print(); }
        catch (_) { window.open(url, '_blank'); }   // navegador sem impressão direta: abre o PDF
      }, 400);
    }, { once: true });
    f.src = url;
    document.body.appendChild(f);
    quadroImpressao = f;
  }

  let ocupadoGrupos = false;
  async function acaoGrupos(ids, acao) {
    const r = estado.resultado;
    if (!r || !r.grupos || ocupadoGrupos) return;
    const gs = r.grupos.filter((g) => ids.includes(g.id) && g.paginas.length);
    if (!gs.length) return;
    ocupadoGrupos = true;
    document.body.classList.add('gerando-grupo');
    try {
      const paginas = gs.flatMap((g) => g.paginas);
      const nome = gs.length === 1 ? gs[0].nome : gs.map((g) => g.nome).join(' + ');
      const nPedidos = gs.reduce((s, g) => s + g.pedidos.length, 0);
      const blob = await pdfDasPaginas(r, paginas, `Etiquetas — ${nome}`);
      if (acao === 'imprimir') imprimirBlob(blob);
      else baixarBlob(blob, nomeArquivoGrupo(gs.length === 1 ? gs[0].nome : 'grupos-selecionados', nPedidos));
      const quando = new Date();
      for (const g of gs) r.impressao.set(g.id, { tipo: acao === 'imprimir' ? 'impresso' : 'baixado', quando, assinatura: g.assinatura });
      if (estado.resultado === r) renderizarGruposResultado(r);
    } catch (e) {
      console.error(e);
      el.erroGeral.textContent = `Não foi possível gerar o PDF do grupo: ${e && e.message ? e.message : e}.`;
      el.erroGeral.hidden = false;
    } finally {
      ocupadoGrupos = false;
      document.body.classList.remove('gerando-grupo');
    }
  }

  async function imprimirPedidoAtual() {
    const r = estado.resultado;
    const p = r && r.paginas[ampIndice];
    if (!p || ocupadoGrupos) return;
    const inf = r.infoPedidos.get(p.pedido);
    if (!inf) return;
    ocupadoGrupos = true;
    try { imprimirBlob(await pdfDasPaginas(r, inf.paginas, `Pedido ${p.pedido}`)); }
    catch (e) { console.error(e); }
    finally { ocupadoGrupos = false; }
  }

  el.gruposLista.addEventListener('change', (e) => {
    const cb = e.target.closest('[data-selecionar]');
    const r = estado.resultado;
    if (!cb || !r) return;
    if (cb.checked) r.selecionados.add(cb.dataset.selecionar); else r.selecionados.delete(cb.dataset.selecionar);
    atualizarBotoesSelecao(r);
  });
  el.gruposLista.addEventListener('click', (e) => {
    const b = e.target.closest('[data-acao-grupo]');
    const r = estado.resultado;
    if (!b || !r || !r.grupos) return;
    const id = b.dataset.grupo;
    if (b.dataset.acaoGrupo === 'ver') {
      const g = r.grupos.find((x) => x.id === id);
      if (!g) return;
      r.filtro = { grupo: g.id, nome: g.nome, paginas: new Set(g.paginas) };
      aplicarFiltroPrevia(r);
      el.blocoPrevia.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else {
      acaoGrupos([id], b.dataset.acaoGrupo);
    }
  });
  const ordemSelecionada = (r) => r.grupos.filter((g) => r.selecionados.has(g.id)).map((g) => g.id);
  el.btnImprimirSel.addEventListener('click', () => { const r = estado.resultado; if (r && r.grupos) acaoGrupos(ordemSelecionada(r), 'imprimir'); });
  el.btnBaixarSel.addEventListener('click', () => { const r = estado.resultado; if (r && r.grupos) acaoGrupos(ordemSelecionada(r), 'baixar'); });
  $('button', el.filtroPrevia).addEventListener('click', () => {
    const r = estado.resultado;
    if (!r) return;
    r.filtro = null;
    aplicarFiltroPrevia(r);
  });

  // ── Cadastro dos grupos ──
  let editando = null;   // id do grupo em edição (null = novo)
  function renderizarCadastro() {
    el.gruposCadastro.innerHTML = '';
    const ativos = gruposCfg.filter((g) => g.ativo).length;
    el.gruposContagem.textContent = gruposCfg.length ? `${plural(gruposCfg.length, 'grupo', 'grupos')} · ${plural(ativos, 'ativo', 'ativos')}` : 'nenhum grupo';
    const ordem = gruposCfg.map((g, i) => ({ g, i })).sort((a, b) => a.g.prioridade - b.g.prioridade || a.i - b.i);
    for (const { g } of ordem) {
      const li = document.createElement('li');
      li.className = `grupo-item${g.ativo ? '' : ' inativo'}`;
      const tg = document.createElement('label');
      tg.className = 'grupo-toggle';
      const cb = document.createElement('input');
      cb.type = 'checkbox'; cb.checked = g.ativo; cb.dataset.ativar = g.id;
      tg.append(cb, g.ativo ? ' Ativo' : ' Inativo');
      const info = document.createElement('div');
      info.className = 'grupo-item-info';
      const nome = document.createElement('strong');
      nome.textContent = g.nome;
      const det = document.createElement('span');
      const partes = [`Prioridade ${g.prioridade}`];
      if (g.palavras.length) partes.push(`Palavras-chave: ${g.palavras.join(', ')}`);
      if (g.skus.length) partes.push(`SKUs: ${g.skus.join(', ')}`);
      det.textContent = partes.join(' · ');
      info.append(nome, det);
      const bts = document.createElement('div');
      bts.className = 'grupo-item-botoes';
      for (const [acao, rot] of [['editar', 'Editar'], ['excluir', 'Excluir']]) {
        const b = document.createElement('button');
        b.type = 'button'; b.className = `link-botao${acao === 'excluir' ? ' perigo' : ''}`;
        b.dataset.acaoCadastro = acao; b.dataset.grupo = g.id; b.textContent = rot;
        bts.append(b);
      }
      li.append(tg, info, bts);
      el.gruposCadastro.append(li);
    }
  }

  function abrirFormulario(g) {
    editando = g ? g.id : null;
    const f = el.grupoForm;
    $('#grupo-form-titulo').textContent = g ? `Editar grupo “${g.nome}”` : 'Novo grupo';
    f.elements.nome.value = g ? g.nome : '';
    f.elements.palavras.value = g ? g.palavras.join('\n') : '';
    f.elements.skus.value = g ? g.skus.join('\n') : '';
    f.elements.prioridade.value = String(g ? g.prioridade : (gruposCfg.reduce((m, x) => Math.max(m, x.prioridade), 0) + 1));
    f.elements.ativo.checked = g ? g.ativo : true;
    $('.grupo-form-erro', f).hidden = true;
    f.hidden = false;
    el.btnNovoGrupo.hidden = true;
    f.elements.nome.focus();
  }
  function fecharFormulario() {
    editando = null;
    el.grupoForm.hidden = true;
    el.btnNovoGrupo.hidden = false;
  }
  function gruposMudaram() {
    salvarGrupos();
    renderizarCadastro();
    atualizarGruposResultado();
  }

  el.btnNovoGrupo.addEventListener('click', () => abrirFormulario(null));
  el.grupoForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const f = el.grupoForm;
    const erro = $('.grupo-form-erro', f);
    const nome = f.elements.nome.value.trim();
    const palavras = listaDeTermos(f.elements.palavras.value);
    const skus = listaDeTermos(f.elements.skus.value);
    const falha = !nome ? 'Dê um nome ao grupo.'
      : [GRUPO_DEMAIS, GRUPO_MISTOS].includes(nome) || [NOME_DEMAIS, NOME_MISTOS].some((n) => semAcento(n) === semAcento(nome)) ? `“${nome}” é um grupo automático — escolha outro nome.`
      : !palavras.length && !skus.length ? 'Cadastre ao menos uma palavra-chave ou um SKU.'
      : null;
    if (falha) { erro.textContent = falha; erro.hidden = false; return; }
    const dados = {
      nome, palavras, skus,
      prioridade: Math.max(1, Math.min(999, Math.round(Number(f.elements.prioridade.value)) || 1)),
      ativo: f.elements.ativo.checked,
    };
    const g = editando && gruposCfg.find((x) => x.id === editando);
    if (g) Object.assign(g, dados);
    else gruposCfg.push({ id: `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, ...dados });
    fecharFormulario();
    gruposMudaram();
  });
  el.grupoForm.addEventListener('click', (e) => { if (e.target.closest('[data-acao="cancelar"]')) fecharFormulario(); });
  el.gruposCadastro.addEventListener('change', (e) => {
    const cb = e.target.closest('[data-ativar]');
    const g = cb && gruposCfg.find((x) => x.id === cb.dataset.ativar);
    if (!g) return;
    g.ativo = cb.checked;
    gruposMudaram();
  });
  el.gruposCadastro.addEventListener('click', (e) => {
    const b = e.target.closest('[data-acao-cadastro]');
    const g = b && gruposCfg.find((x) => x.id === b.dataset.grupo);
    if (!g) return;
    if (b.dataset.acaoCadastro === 'editar') abrirFormulario(g);
    else if (window.confirm(`Excluir o grupo “${g.nome}”? Os pedidos dele voltam para os outros grupos.`)) {
      gruposCfg = gruposCfg.filter((x) => x !== g);
      for (const [p, id] of estado.manualGrupos) if (id === g.id) estado.manualGrupos.delete(p);
      if (editando === g.id) fecharFormulario();
      gruposMudaram();
    }
  });
  renderizarCadastro();
  if (gruposCfg.length) el.gruposDetalhes.open = true;

  // ═══════════════════════════ Histórico de gerações ═══════════════════════════
  // Cada PDF gerado vira uma entrada salva no localStorage: pedidos, produtos, loja e lote.
  // "Ler de novo só os que deram erro" atualiza a entrada do mesmo lote em vez de somar outra.
  const CHAVE_HISTORICO = 'integrador.historico';
  const MAX_HISTORICO = 3000;
  const hist = {
    detalhes: $('#historico-detalhes'), resumo: $('#historico-resumo'), totais: $('#historico-totais'),
    linhas: $('#historico-linhas'), vazio: $('#historico-vazio'),
    btnCsv: $('#btn-historico-csv'), btnLimpar: $('#btn-historico-limpar'),
    dia: $('#historico-dia'), ant: $('#historico-dia-ant'), prox: $('#historico-dia-prox'),
    hoje: $('#historico-hoje'), todos: $('#historico-todos'), info: $('#historico-filtro-info'),
  };
  function lerHistorico() {
    try {
      const v = JSON.parse(localStorage.getItem(CHAVE_HISTORICO) || '[]');
      return Array.isArray(v) ? v.filter((h) => h && h.data) : [];
    } catch (_) { return []; }
  }
  function salvarHistorico(lista) {
    try { localStorage.setItem(CHAVE_HISTORICO, JSON.stringify(lista.slice(-MAX_HISTORICO))); } catch (e) { console.warn('Histórico não pôde ser salvo:', e); }
  }
  function registrarHistorico(incluidos, problemas, reler) {
    if (!incluidos || !incluidos.length) return;
    const porPedido = new Map();
    for (const p of incluidos) if (!porPedido.has(p.pedido)) porPedido.set(p.pedido, p);
    const lojas = new Map(), lotes = new Set();
    let produtos = 0, semProdutos = 0;
    for (const p of porPedido.values()) {
      const itens = p.guias.flatMap((g) => g.itens || []);
      const q = itens.reduce((s, it) => s + (it.quantidade || 0), 0);
      if (!itens.length) semProdutos++;
      produtos += q;
      const nome = lojaDaGuia(p.guias) || 'Loja não identificada';
      const l = lojas.get(nome) || { nome, pedidos: 0, produtos: 0, lotes: [] };
      const lote = loteDoArquivo(p.etiqueta.arquivo.nome) || p.etiqueta.arquivo.nome;
      l.pedidos++; l.produtos += q;
      if (!l.lotes.includes(lote)) l.lotes.push(lote);
      lojas.set(nome, l);
      lotes.add(lote);
    }
    const entrada = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      data: new Date().toISOString(),
      pedidos: porPedido.size,
      etiquetas: incluidos.length,
      produtos, semProdutos,
      naoIncluidos: (problemas || []).length,
      lojas: [...lojas.values()].sort((a, b) => b.pedidos - a.pedidos),
      lotes: [...lotes],
      arquivos: {
        etiquetas: estado.etiquetas.map((a) => a.nome),
        guias: estado.guias.map((a) => a.nome),
      },
      releitura: false,
    };
    const lista = lerHistorico();
    const i = reler && estado.historicoId ? lista.findIndex((h) => h.id === estado.historicoId) : -1;
    if (i >= 0) {
      entrada.id = lista[i].id;
      entrada.releitura = true;
      lista[i] = entrada;
    } else {
      lista.push(entrada);
    }
    estado.historicoId = entrada.id;
    salvarHistorico(lista);
    renderizarHistorico();
  }
  // Dia no fuso do computador, no formato do campo de data (aaaa-mm-dd).
  const diaLocal = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const dataCurta = (dia) => { const [a, m, d] = dia.split('-'); return `${d}/${m}/${a}`; };
  const dataHist = (iso) => new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  function renderizarHistorico() {
    const lista = lerHistorico();
    hist.linhas.innerHTML = '';
    hist.totais.innerHTML = '';
    hist.vazio.hidden = !!lista.length;
    hist.linhas.closest('.historico-tabela-wrap').hidden = !lista.length;
    hist.btnCsv.disabled = hist.btnLimpar.disabled = !lista.length;
    // Totais: hoje, este mês e tudo.
    const agora = new Date();
    const mesmoDia = (d) => d.getFullYear() === agora.getFullYear() && d.getMonth() === agora.getMonth() && d.getDate() === agora.getDate();
    const mesmoMes = (d) => d.getFullYear() === agora.getFullYear() && d.getMonth() === agora.getMonth();
    const somar = (f) => lista.filter((h) => f(new Date(h.data))).reduce((s, h) => ({ g: s.g + 1, p: s.p + h.pedidos, q: s.q + h.produtos }), { g: 0, p: 0, q: 0 });
    const hoje = somar(mesmoDia), mes = somar(mesmoMes), tudo = somar(() => true);
    hist.resumo.textContent = lista.length ? `hoje: ${plural(hoje.p, 'pedido', 'pedidos')} · ${plural(hoje.q, 'produto', 'produtos')}` : '';
    // Filtro do calendário: só as gerações do dia escolhido (vazio = todas).
    const dia = hist.dia.value;
    const doDia = dia ? lista.filter((h) => diaLocal(new Date(h.data)) === dia) : lista;
    const tDia = dia ? somar((d) => diaLocal(d) === dia) : null;
    hist.todos.disabled = !dia;
    hist.btnCsv.textContent = dia ? `Exportar o dia ${dataCurta(dia)} (.csv)` : 'Exportar histórico (.csv)';
    hist.btnCsv.disabled = !doDia.length;
    hist.info.textContent = !lista.length ? ''
      : !dia ? `mostrando todas as ${plural(lista.length, 'geração', 'gerações')}`
        : doDia.length ? `${plural(doDia.length, 'geração', 'gerações')} em ${dataCurta(dia)}`
          : `nenhuma impressão gerada em ${dataCurta(dia)}`;
    if (lista.length) {
      const cards = [['Hoje', hoje], ['Este mês', mes], ['Total registrado', tudo]];
      if (dia) cards.unshift([`Dia ${dataCurta(dia)}`, tDia, true]);
      for (const [rotulo, t, sel] of cards) {
        const d = document.createElement('div');
        d.className = sel ? 'total selecionado' : 'total';
        const s = document.createElement('strong');
        s.textContent = `${plural(t.p, 'pedido', 'pedidos')} · ${plural(t.q, 'produto', 'produtos')}`;
        d.append(rotulo, s, `${plural(t.g, 'geração', 'gerações')}`);
        hist.totais.append(d);
      }
    }
    hist.linhas.closest('.historico-tabela-wrap').hidden = !doDia.length;
    for (const h of [...doDia].reverse()) {
      const tr = document.createElement('tr');
      const td = (txt, cls) => { const c = document.createElement('td'); if (cls) c.className = cls; if (txt != null) c.append(txt); tr.append(c); return c; };
      const sub = (txt) => { const s = document.createElement('span'); s.className = 'sub'; s.textContent = txt; return s; };
      const cData = td(dataHist(h.data));
      if (h.releitura) cData.append(sub('atualizado após ler de novo'));
      const cLoja = td(null);
      for (const l of h.lojas || []) {
        cLoja.append(l.nome);
        if ((h.lojas || []).length > 1) cLoja.append(sub(`${plural(l.pedidos, 'pedido', 'pedidos')} · ${plural(l.produtos, 'produto', 'produtos')}${l.lotes ? ` · lote ${l.lotes.join(', ')}` : ''}`));
        else cLoja.append(document.createElement('br'));
      }
      td((h.lotes || []).join(', '), 'lote');
      const cPed = td(fmtInt(h.pedidos), 'num');
      if (h.etiquetas > h.pedidos) cPed.append(sub(`${fmtInt(h.etiquetas)} etiquetas`));
      const cProd = td(fmtInt(h.produtos), 'num');
      if (h.semProdutos) cProd.append(sub(`${plural(h.semProdutos, 'pedido sem produtos lidos', 'pedidos sem produtos lidos')}`));
      const cErr = td(fmtInt(h.naoIncluidos || 0), 'num');
      if (h.naoIncluidos) cErr.classList.add('erros');
      hist.linhas.append(tr);
    }
  }
  function exportarHistoricoCsv() {
    const dia = hist.dia.value;
    const lista = lerHistorico().filter((h) => !dia || diaLocal(new Date(h.data)) === dia);
    if (!lista.length) return;
    const cel = (v) => { const s = String(v == null ? '' : v); return /[";\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const linhas = [['Data', 'Hora', 'Loja', 'Lote', 'Pedidos', 'Produtos', 'Pedidos sem produtos lidos', 'Etiquetas (volumes)', 'Não incluídos no PDF', 'Arquivos de etiquetas', 'Arquivos de guias'].join(';')];
    for (const h of lista) {
      const d = new Date(h.data);
      // Uma linha por loja; "Não incluídos" vai só na primeira linha de cada geração.
      (h.lojas && h.lojas.length ? h.lojas : [{ nome: '', pedidos: h.pedidos, produtos: h.produtos }]).forEach((l, i) => {
        linhas.push([
          d.toLocaleDateString('pt-BR'), d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }),
          l.nome, (l.lotes || h.lotes || []).join(', '), l.pedidos, l.produtos,
          i === 0 ? h.semProdutos || 0 : '', i === 0 ? h.etiquetas : '', i === 0 ? h.naoIncluidos || 0 : '',
          ((h.arquivos && h.arquivos.etiquetas) || []).join(', '), ((h.arquivos && h.arquivos.guias) || []).join(', '),
        ].map(cel).join(';'));
      });
    }
    const blob = new Blob(['﻿' + linhas.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const p = (x) => String(x).padStart(2, '0');
    const n = new Date();
    a.href = url; a.download = dia ? `historico-integrador_dia_${dia}.csv` : `historico-integrador_${n.getFullYear()}-${p(n.getMonth() + 1)}-${p(n.getDate())}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  hist.btnCsv.addEventListener('click', exportarHistoricoCsv);
  // Calendário do histórico: escolher um dia, andar um dia para trás/frente, hoje, todos.
  const mudarDia = (dia) => { hist.dia.value = dia || ''; renderizarHistorico(); };
  const passoDia = (n) => {
    const base = hist.dia.value ? new Date(`${hist.dia.value}T12:00:00`) : new Date();
    base.setDate(base.getDate() + n);
    mudarDia(diaLocal(base));
  };
  hist.dia.addEventListener('change', () => renderizarHistorico());
  hist.ant.addEventListener('click', () => passoDia(-1));
  hist.prox.addEventListener('click', () => passoDia(1));
  hist.hoje.addEventListener('click', () => mudarDia(diaLocal(new Date())));
  hist.todos.addEventListener('click', () => mudarDia(''));
  hist.btnLimpar.addEventListener('click', () => {
    const n = lerHistorico().length;
    if (!n) return;
    if (!window.confirm(`Apagar as ${n} gerações do histórico? Isso não pode ser desfeito. (Dica: exporte o .csv antes.)`)) return;
    salvarHistorico([]);
    estado.historicoId = null;
    renderizarHistorico();
  });
  renderizarHistorico();
  // PDFs adicionados antes do F5 voltam para a tela.
  restaurarArquivos().catch((e) => console.warn('Restauração dos arquivos:', e));

  // ── Eventos globais ──
  el.btnJuntar.addEventListener('click', () => juntar(false));
  el.btnReler.addEventListener('click', () => juntar(true));
  el.btnBaixar.addEventListener('click', baixar);
  el.previa.addEventListener('click', (e) => {
    const fig = e.target.closest('.pv');
    if (fig) abrirAmpliacao(Number(fig.dataset.indice));
  });
  el.amp.addEventListener('click', (e) => {
    const b = e.target.closest('[data-acao]');
    if (b) {
      if (b.dataset.acao === 'fechar') fecharAmpliacao();
      else if (b.dataset.acao === 'imprimir-pedido') imprimirPedidoAtual();
      else passoAmpliacao(b.dataset.acao === 'proxima' ? 1 : -1);
      return;
    }
    if (e.target === el.ampCorpo) fecharAmpliacao();
  });
  document.addEventListener('keydown', (e) => {
    if (el.amp.hidden) return;
    if (e.key === 'Escape') fecharAmpliacao();
    else if (e.target === el.ampGrupo) return;   // setas trocam o grupo no seletor
    else if (e.key === 'ArrowRight') passoAmpliacao(1);
    else if (e.key === 'ArrowLeft') passoAmpliacao(-1);
  });
  // Evita que o navegador abra um PDF solto fora das áreas de upload.
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());

  // ── Inicialização ──
  const bibliotecas = carregarBibliotecas().then(() => {
    estado.pronto = true;
    el.estadoLibs.textContent = '';
    atualizarBotao();
  }, (e) => {
    console.error(e);
    el.estadoLibs.textContent = 'Não foi possível carregar os componentes de leitura de PDF. Verifique a conexão com a internet e recarregue a página.';
    el.estadoLibs.classList.add('erro');
    throw e;
  });
  bibliotecas.catch(() => {});

  // ═══════════════ Puxar arquivos de uma pasta do computador (dia + período) ═══════════════
  // Opção adicional: só ESCOLHE arquivos e os entrega a adicionarArquivos(), igual a arrastar.
  // O filtro usa a data/hora do arquivo no computador (lastModified = quando terminou o download).
  const pasta = (() => {
    const q = (s) => document.getElementById(s);
    const ui = {
      detalhes: q('pasta-detalhes'), resumo: q('pasta-resumo'), escolher: q('pasta-escolher'), nome: q('pasta-nome'),
      ler: q('pasta-ler'), input: q('pasta-input'), dia: q('pasta-dia'), ant: q('pasta-dia-ant'), prox: q('pasta-dia-prox'),
      hoje: q('pasta-hoje'), livre: q('pasta-livre'), de: q('pasta-de'), ate: q('pasta-ate'), info: q('pasta-info'),
      todos: q('pasta-todos'), linhas: q('pasta-linhas'), adicionar: q('pasta-adicionar'),
    };
    if (!ui.detalhes) return null;
    const CHAVE_FILTRO = 'integrador.pastaFiltro';
    // Períodos definidos pelo usuário: manhã = 06:00 até 11:30 (inclusive); tarde = do meio-dia em diante.
    const PERIODOS = { manha: ['06:00', '11:30'], tarde: ['12:00', '23:59'], dia: ['00:00', '23:59'] };
    const st = { handle: null, arquivos: null, tipos: new Map(), marcados: new Map(), lendo: false, geracao: 0 };
    const temPicker = typeof window.showDirectoryPicker === 'function';

    // ── Pasta lembrada entre sessões (só com o seletor de pastas do Edge/Chrome) ──
    const bdPasta = () => new Promise((ok, falha) => {
      const req = indexedDB.open('integrador-pasta', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('pasta');
      req.onsuccess = () => ok(req.result);
      req.onerror = () => falha(req.error);
    });
    const guardarHandle = async (h) => {
      try { const db = await bdPasta(); db.transaction('pasta', 'readwrite').objectStore('pasta').put(h, 'atual'); } catch (e) { console.warn('Pasta:', e); }
    };
    const lerHandle = async () => {
      try {
        const db = await bdPasta();
        return await new Promise((ok) => { const r = db.transaction('pasta').objectStore('pasta').get('atual'); r.onsuccess = () => ok(r.result || null); r.onerror = () => ok(null); });
      } catch (_) { return null; }
    };

    // ── Filtro: dia + período ──
    const periodo = () => (document.querySelector('input[name="pasta-periodo"]:checked') || {}).value || 'dia';
    function janela() {
      const dia = ui.dia.value;
      if (!dia) return null;
      const [a, m, d] = dia.split('-').map(Number);
      const p = periodo();
      const [de, ate] = p === 'livre' ? [ui.de.value, ui.ate.value] : PERIODOS[p];
      if (!de || !ate) return null;
      const hora = (t, extraMin) => { const [h, mi] = t.split(':').map(Number); return new Date(a, m - 1, d, h, mi + extraMin, 0, 0); };
      const ini = hora(de, 0), fim = hora(ate, 1);   // "até 11:30" inclui o minuto 11:30 inteiro
      if (fim <= ini) return { erro: 'O horário final precisa ser depois do inicial.' };
      return { ini, fim, de, ate, p };
    }
    function salvarFiltro() {
      try { localStorage.setItem(CHAVE_FILTRO, JSON.stringify({ periodo: periodo(), de: ui.de.value, ate: ui.ate.value })); } catch (_) { /* ignora */ }
    }
    function carregarFiltro() {
      try {
        const f = JSON.parse(localStorage.getItem(CHAVE_FILTRO) || 'null');
        if (!f) return;
        const r = document.querySelector(`input[name="pasta-periodo"][value="${f.periodo}"]`);
        if (r) r.checked = true;
        if (f.de) ui.de.value = f.de;
        if (f.ate) ui.ate.value = f.ate;
      } catch (_) { /* ignora */ }
    }

    // ── Leitura da pasta: só os PDFs que estão direto nela (sem subpastas) ──
    async function lerPasta(pedirPermissao) {
      if (!st.handle || st.lendo) return;
      st.lendo = true;
      ui.info.classList.remove('erro');
      ui.info.textContent = 'Lendo a pasta…';
      try {
        let perm = await st.handle.queryPermission({ mode: 'read' });
        if (perm !== 'granted' && pedirPermissao) perm = await st.handle.requestPermission({ mode: 'read' });
        if (perm !== 'granted') {
          st.arquivos = null;
          ui.info.textContent = 'Clique em “Ler a pasta de novo” e permita o acesso para ver os arquivos.';
          renderizar();
          return;
        }
        const lista = [];
        for await (const h of st.handle.values()) {
          if (h.kind !== 'file' || !/\.pdf$/i.test(h.name)) continue;
          try { lista.push(await h.getFile()); } catch (_) { /* arquivo em uso ou apagado: ignora */ }
        }
        st.arquivos = lista;
      } catch (e) {
        console.warn('Pasta:', e);
        st.arquivos = null;
        ui.info.classList.add('erro');
        ui.info.textContent = 'Não foi possível ler a pasta. Escolha a pasta de novo.';
      } finally { st.lendo = false; }
      renderizar();
    }
    async function escolherPasta() {
      if (estado.processando) return;
      if (!temPicker) { ui.input.click(); return; }
      try {
        st.handle = await window.showDirectoryPicker({ id: 'integrador-pasta', mode: 'read', startIn: 'downloads' });
      } catch (e) { if (e && e.name !== 'AbortError') console.warn('Pasta:', e); return; }
      st.marcados.clear();
      guardarHandle(st.handle);
      mostrarNome();
      await lerPasta(true);
    }
    // Alternativa sem o seletor de pastas: o navegador entrega todos os arquivos da pasta de uma vez.
    ui.input.addEventListener('change', () => {
      const files = ui.input.files ? [...ui.input.files] : [];
      ui.input.value = '';
      if (!files.length) return;
      const primeiro = (files[0].webkitRelativePath || '').split('/')[0];
      st.handle = null;
      st.marcados.clear();
      st.arquivos = files.filter((f) => /\.pdf$/i.test(f.name) && (f.webkitRelativePath || f.name).split('/').length <= 2);
      ui.nome.textContent = primeiro ? `Pasta: ${primeiro}` : 'Pasta escolhida';
      ui.ler.hidden = true;
      renderizar();
    });
    function mostrarNome() {
      ui.nome.textContent = st.handle ? `Pasta: ${st.handle.name}` : 'Nenhuma pasta escolhida';
      ui.ler.hidden = !st.handle;
    }

    // ── Etiqueta ou guia? Lê só o texto da 1ª página (a etiqueta real é imagem, sem texto). ──
    const chaveDe = (f) => `${f.name}|${f.size}|${f.lastModified}`;
    async function classificar(f) {
      const k = chaveDe(f);
      if (st.tipos.has(k)) return st.tipos.get(k);
      let tipo = '';
      try {
        await bibliotecas;
        const dados = new Uint8Array(await f.arrayBuffer());
        if (temCabecalhoPdf(dados)) {
          const tarefa = pdfjs.getDocument(opcoesPdfjs(dados));
          try {
            const doc = await tarefa.promise;
            const page = await doc.getPage(1);
            const texto = juntarTexto((await page.getTextContent()).items);
            if (/ID do pedido|Guia de remessa|Obrigado por comprar|packing.?slip/i.test(texto)) tipo = 'guias';
            else if (texto.replace(/\s+/g, '').length < 8) tipo = 'etiquetas';
          } finally { try { await tarefa.destroy(); } catch (_) { /* ignora */ } }
        }
      } catch (e) { console.warn('Pasta, leitura de', f.name, e); }
      if (!tipo && loteDoArquivo(f.name)) tipo = 'etiquetas';
      st.tipos.set(k, tipo);
      return tipo;
    }

    const jaNaLista = (f) => { const k = chaveDe(f); return estado.etiquetas.some((a) => a.chave === k) || estado.guias.some((a) => a.chave === k); };
    const fmtQuando = (ms) => new Date(ms).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    let filtrados = [];

    function renderizar() {
      const ger = ++st.geracao;
      ui.linhas.innerHTML = '';
      const wrap = ui.linhas.closest('.historico-tabela-wrap');
      filtrados = [];
      ui.resumo.textContent = '';
      if (!st.arquivos) { wrap.hidden = true; if (!st.handle && !ui.info.classList.contains('erro')) ui.info.textContent = ''; atualizarBotao(); return; }
      const j = janela();
      ui.info.classList.toggle('erro', !!(j && j.erro));
      if (!j || j.erro) { wrap.hidden = true; ui.info.textContent = j ? j.erro : 'Escolha o dia.'; atualizarBotao(); return; }
      const doDia = st.arquivos.filter((f) => diaLocal(new Date(f.lastModified)) === ui.dia.value);
      filtrados = doDia.filter((f) => f.lastModified >= j.ini.getTime() && f.lastModified < j.fim.getTime())
        .sort((a, b) => a.lastModified - b.lastModified);
      const fora = doDia.length - filtrados.length;
      const quando = j.p === 'dia' ? `em ${dataCurta(ui.dia.value)}` : `em ${dataCurta(ui.dia.value)}, das ${j.de} até ${j.ate}`;
      ui.info.textContent = !st.arquivos.length ? 'Nenhum PDF nesta pasta.'
        : !filtrados.length ? `Nenhum PDF baixado ${quando}.${fora ? ` (${plural(fora, 'outro arquivo', 'outros arquivos')} desse dia, fora do período.)` : ''}`
          : `${plural(filtrados.length, 'PDF baixado', 'PDFs baixados')} ${quando}.${fora ? ` ${plural(fora, 'outro arquivo', 'outros arquivos')} desse dia ficaram fora do período.` : ''}`;
      ui.resumo.textContent = filtrados.length ? plural(filtrados.length, 'arquivo no período', 'arquivos no período') : '';
      wrap.hidden = !filtrados.length;
      for (const f of filtrados) {
        const k = chaveDe(f);
        const ja = jaNaLista(f);
        const tr = document.createElement('tr');
        if (ja) tr.className = 'ja';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.disabled = ja;
        cb.setAttribute('aria-label', `Adicionar ${f.name}`);
        const sel = document.createElement('select');
        sel.disabled = ja;
        sel.innerHTML = '<option value="">Lendo…</option><option value="etiquetas">1 · Etiquetas de envio</option><option value="guias">2 · Guias de remessa</option>';
        const td = (conteudo, cls) => { const c = document.createElement('td'); if (cls) c.className = cls; c.append(conteudo); tr.append(c); return c; };
        td(cb);
        const cNome = td(f.name, 'nome');
        if (ja) { const s = document.createElement('span'); s.className = 'sub'; s.textContent = 'já está na lista'; cNome.append(s); }
        td(fmtQuando(f.lastModified));
        td(fmtTamanho(f.size), 'num');
        td(sel);
        ui.linhas.append(tr);
        const aplicar = (tipo) => {
          sel.value = tipo;
          sel.options[0].textContent = 'Escolha…';
          sel.classList.toggle('indefinido', !tipo);
          const m = st.marcados.has(k) ? st.marcados.get(k) : !!tipo;
          cb.checked = !ja && !!tipo && m;
          cb.disabled = ja || !tipo;
          atualizarBotao();
        };
        cb.addEventListener('change', () => { st.marcados.set(k, cb.checked); atualizarBotao(); });
        sel.addEventListener('change', () => { st.tipos.set(k, sel.value); st.marcados.set(k, !!sel.value); aplicar(sel.value); });
        tr._arquivo = f; tr._cb = cb; tr._sel = sel;
        classificar(f).then((tipo) => { if (ger === st.geracao) aplicar(st.tipos.get(k) || tipo); });
      }
      atualizarBotao();
    }
    function linhas() { return [...ui.linhas.children]; }
    function atualizarBotao() {
      const ls = linhas();
      const marcadas = ls.filter((tr) => tr._cb.checked);
      ui.adicionar.disabled = !marcadas.length || estado.processando;
      ui.adicionar.textContent = marcadas.length ? `Adicionar ${plural(marcadas.length, 'arquivo marcado', 'arquivos marcados')} às listas` : 'Adicionar os marcados às listas';
      const possiveis = ls.filter((tr) => !tr._cb.disabled);
      ui.todos.disabled = !possiveis.length;
      ui.todos.checked = !!possiveis.length && possiveis.every((tr) => tr._cb.checked);
      ui.todos.indeterminate = marcadas.length > 0 && !ui.todos.checked;
    }
    ui.todos.addEventListener('change', () => {
      for (const tr of linhas()) if (!tr._cb.disabled) { tr._cb.checked = ui.todos.checked; st.marcados.set(chaveDe(tr._arquivo), tr._cb.checked); }
      atualizarBotao();
    });
    ui.adicionar.addEventListener('click', () => {
      if (estado.processando) return;
      const por = { etiquetas: [], guias: [] };
      for (const tr of linhas()) if (tr._cb.checked && por[tr._sel.value]) por[tr._sel.value].push(tr._arquivo);
      for (const tipo of ['etiquetas', 'guias']) if (por[tipo].length) adicionarArquivos(tipo, por[tipo]);
      for (const tr of linhas()) st.marcados.delete(chaveDe(tr._arquivo));
      renderizar();
    });

    // ── Eventos do filtro ──
    const passo = (n) => { const b = ui.dia.value ? new Date(`${ui.dia.value}T12:00:00`) : new Date(); b.setDate(b.getDate() + n); ui.dia.value = diaLocal(b); renderizar(); };
    ui.dia.addEventListener('change', renderizar);
    ui.ant.addEventListener('click', () => passo(-1));
    ui.prox.addEventListener('click', () => passo(1));
    ui.hoje.addEventListener('click', () => { ui.dia.value = diaLocal(new Date()); renderizar(); });
    for (const r of document.querySelectorAll('input[name="pasta-periodo"]')) {
      r.addEventListener('change', () => { ui.livre.hidden = periodo() !== 'livre'; salvarFiltro(); renderizar(); });
    }
    for (const t of [ui.de, ui.ate]) t.addEventListener('change', () => { salvarFiltro(); renderizar(); });
    ui.detalhes.addEventListener('toggle', () => { if (ui.detalhes.open) renderizar(); });
    ui.escolher.addEventListener('click', escolherPasta);
    ui.ler.addEventListener('click', () => lerPasta(true));

    ui.dia.value = diaLocal(new Date());
    carregarFiltro();
    ui.livre.hidden = periodo() !== 'livre';
    if (temPicker) {
      lerHandle().then((h) => { if (h) { st.handle = h; mostrarNome(); lerPasta(false); } });
    }
    return { renderizar, janela, st };
  })();

  // Interface para testes automatizados e diagnóstico (não altera o fluxo normal).
  window.IntegradorEtiquetas = {
    CONFIG, estado,
    adicionar: adicionarArquivos,
    juntar,
    pronto: () => bibliotecas,
    internos: { extrairPedidos, extrairCeps, calcularLayout, detectar1D, detectarQR, medianaFontes, matrizDesenho, estatOcr },
  };
})();
