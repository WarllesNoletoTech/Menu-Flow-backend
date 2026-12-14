import { deflateSync, inflateSync } from "node:zlib";

type Report = {
  reportNumber: string;
  developmentFee?: boolean;
  dueDate?: Date;
  settlementStatus?: string;
  periodStart: Date | string;
  periodEnd: Date | string;
  generatedAt: Date | string;
  orderCount: number;
  serviceFeeTotalCents: number;
  includeMonthlyFee: boolean;
  monthlyFeeCents: number;
  totalCents: number;
  timezone: string;
  restaurantSnapshot: Record<string, unknown>;
  paymentSnapshot?: { pixReceiverName?: string; pixKey?: string };
};

type Item = {
  orderNumber: string;
  completedAt: Date | string;
  fulfillment: string;
  orderTotalCents: number;
  feeCents: number;
};

const PAGE_WIDTH = 595;
const PAGE_HEIGHT = 842;
// Formatação inspirada na ABNT NBR 14724: papel A4, margem superior/esquerda
// de aproximadamente 3 cm e inferior/direita de aproximadamente 2 cm.
const MARGIN_LEFT = 85;
const MARGIN_RIGHT = 57;
const MARGIN_TOP = 85;
const MARGIN_BOTTOM = 57;
const CONTENT_RIGHT = PAGE_WIDTH - MARGIN_RIGHT;
const GRAPHITE = "0.059 0.078 0.102";
const EMERALD = "0 0.49 0.384";
const LIME = "0.714 1 0.231";
const BORDER = "0.831 0.855 0.875";
const ICE = "0.961 0.969 0.976";
const MUTED = "0.306 0.361 0.416";

export const normalizePdfText = (value: unknown) =>
  String(value ?? "")
    .normalize("NFC")
    .replace(/[\u00a0\u202f]/g, " ")
    .replace(/\r\n?/g, "\n");

const money = (n: number) =>
  normalizePdfText(
    (n / 100).toLocaleString("pt-BR", {
      style: "currency",
      currency: "BRL",
    }),
  );

const date = (v: Date | string, tz: string) =>
  normalizePdfText(
    new Intl.DateTimeFormat("pt-BR", { timeZone: tz }).format(new Date(v)),
  );

const time = (v: Date | string, tz: string) =>
  normalizePdfText(
    new Intl.DateTimeFormat("pt-BR", {
      timeZone: tz,
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(v)),
  );

// As fontes Type1 padrão do PDF trabalham com WinAnsi. O encoder abaixo mantém
// a ortografia pt-BR (acentos, cedilha e pontuação) sem transliteração para ASCII.
const cp1252: Record<number, number> = {
  0x20ac: 0x80,
  0x201a: 0x82,
  0x0192: 0x83,
  0x201e: 0x84,
  0x2026: 0x85,
  0x2020: 0x86,
  0x2021: 0x87,
  0x02c6: 0x88,
  0x2030: 0x89,
  0x0160: 0x8a,
  0x2039: 0x8b,
  0x0152: 0x8c,
  0x017d: 0x8e,
  0x2018: 0x91,
  0x2019: 0x92,
  0x201c: 0x93,
  0x201d: 0x94,
  0x2022: 0x95,
  0x2013: 0x96,
  0x2014: 0x97,
  0x02dc: 0x98,
  0x2122: 0x99,
  0x0161: 0x9a,
  0x203a: 0x9b,
  0x0153: 0x9c,
  0x017e: 0x9e,
  0x0178: 0x9f,
};

export function encodeWinAnsi(value: unknown) {
  const bytes: number[] = [];
  for (const char of normalizePdfText(value)) {
    const code = char.codePointAt(0)!;
    const byte = code <= 0xff ? code : cp1252[code];
    if (byte === undefined)
      throw new Error(
        `Caractere não suportado pela fonte WinAnsi: U+${code.toString(16).toUpperCase()}`,
      );
    if (byte === 0x28 || byte === 0x29 || byte === 0x5c) bytes.push(0x5c);
    bytes.push(byte);
  }
  return Buffer.from(bytes);
}

type PngImage = {
  width: number;
  height: number;
  rgb: Buffer;
  alpha?: Buffer;
};

function pngImage(png: Buffer): PngImage {
  if (png.subarray(1, 4).toString() !== "PNG")
    throw new Error("Logo não é PNG.");
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const depth = png[24];
  const color = png[25];
  const interlace = png[28];
  if (depth !== 8 || ![2, 6].includes(color) || interlace !== 0)
    throw new Error("Formato PNG da logo não suportado.");

  const chunks: Buffer[] = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    const kind = png.subarray(at + 4, at + 8).toString();
    if (kind === "IDAT") chunks.push(png.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }

  const raw = inflateSync(Buffer.concat(chunks));
  const bpp = color === 6 ? 4 : 3;
  const stride = width * bpp;
  const decoded = Buffer.alloc(stride * height);
  let source = 0;
  for (let row = 0; row < height; row++) {
    const filter = raw[source++];
    for (let x = 0; x < stride; x++) {
      const current = raw[source++];
      const left = x >= bpp ? decoded[row * stride + x - bpp] : 0;
      const up = row ? decoded[(row - 1) * stride + x] : 0;
      const upperLeft = row && x >= bpp ? decoded[(row - 1) * stride + x - bpp] : 0;
      let prediction = 0;
      if (filter === 1) prediction = left;
      else if (filter === 2) prediction = up;
      else if (filter === 3) prediction = Math.floor((left + up) / 2);
      else if (filter === 4) {
        const p = left + up - upperLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upperLeft);
        prediction = pa <= pb && pa <= pc ? left : pb <= pc ? up : upperLeft;
      } else if (filter !== 0) {
        throw new Error("Filtro PNG não suportado.");
      }
      decoded[row * stride + x] = (current + prediction) & 255;
    }
  }

  if (color === 2) {
    return { width, height, rgb: deflateSync(decoded) };
  }

  const rgb = Buffer.alloc(width * height * 3);
  const alpha = Buffer.alloc(width * height);
  let r = 0;
  let a = 0;
  for (let i = 0; i < decoded.length; i += 4) {
    rgb[r++] = decoded[i];
    rgb[r++] = decoded[i + 1];
    rgb[r++] = decoded[i + 2];
    alpha[a++] = decoded[i + 3];
  }
  return {
    width,
    height,
    rgb: deflateSync(rgb),
    alpha: deflateSync(alpha),
  };
}

const helveticaWidths: Record<string, number> = {
  A: 667, B: 667, C: 722, D: 722, E: 667, F: 611, G: 778, H: 722, I: 278, J: 500,
  K: 667, L: 556, M: 833, N: 722, O: 778, P: 667, Q: 778, R: 722, S: 667, T: 611,
  U: 722, V: 667, W: 944, X: 667, Y: 667, Z: 611,
  c: 500, f: 278, i: 222, j: 222, k: 500, l: 222, m: 833, r: 333, s: 500,
  t: 278, v: 500, w: 722, x: 500, y: 500, z: 500,
  " ": 278, ",": 278, ".": 278, ":": 278, "-": 333, "/": 278, "%": 889,
};

function approximateWidth(value: unknown, size: number, bold = false) {
  const text = normalizePdfText(value).normalize("NFD").replace(/\p{Mark}/gu, "");
  const width = Array.from(text).reduce((total, glyph) => total + (helveticaWidths[glyph] ?? 556), 0);
  return width * size / 1000 * (bold ? 1.025 : 1);
}

export function renderBillingReportPdf(
  report: Report,
  items: Item[],
  logo?: Buffer,
) {
  // 17 linhas por página deixam espaço para identificação, resumo financeiro e PIX
  // sem invadir as margens do documento.
  const perPage = 17;
  const pages = Math.max(1, Math.ceil(items.length / perPage));
  const objects: Array<Buffer | string> = [];
  const add = (v: Buffer | string) => {
    objects.push(v);
    return objects.length;
  };

  const font = add(
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  );
  const bold = add(
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
  );

  let imageId: number | undefined;
  let imageSize: { width: number; height: number } | undefined;
  let maskId: number | undefined;
  if (logo) {
    const image = pngImage(logo);
    imageSize = image;
    if (image.alpha) {
      maskId = add(
        Buffer.concat([
          Buffer.from(
            `<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${image.alpha.length} >>\nstream\n`,
          ),
          image.alpha,
          Buffer.from("\nendstream"),
        ]),
      );
    }
    imageId = add(
      Buffer.concat([
        Buffer.from(
          `<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode${maskId ? ` /SMask ${maskId} 0 R` : ""} /Length ${image.rgb.length} >>\nstream\n`,
        ),
        image.rgb,
        Buffer.from("\nendstream"),
      ]),
    );
  }

  const pageIds: number[] = [];
  const contents: number[] = [];

  for (let page = 0; page < pages; page++) {
    const rows = items.slice(page * perPage, (page + 1) * perPage);
    const out: Buffer[] = [];
    const raw = (s: string) => out.push(Buffer.from(s + "\n", "ascii"));
    const t = (
      x: number,
      y: number,
      value: unknown,
      size = 10,
      b = false,
    ) => {
      out.push(
        Buffer.from(`BT /${b ? "B" : "F"} ${size} Tf ${x} ${y} Td (`, "ascii"),
        encodeWinAnsi(value),
        Buffer.from(") Tj ET\n", "ascii"),
      );
    };
    const tRight = (
      right: number,
      y: number,
      value: unknown,
      size = 10,
      b = false,
    ) => t(Math.max(MARGIN_LEFT, right - approximateWidth(value, size, b)), y, value, size, b);
    const line = (y: number, branded = false) =>
      raw(
        `${branded ? EMERALD : BORDER} RG ${MARGIN_LEFT} ${y} m ${CONTENT_RIGHT} ${y} l S`,
      );

    // Número de página na margem superior, no padrão de paginação acadêmica.
    raw(`${MUTED} rg`);
    tRight(CONTENT_RIGHT, PAGE_HEIGHT - 35, `Página ${page + 1} de ${pages}`, 8);

    // Cabeçalho institucional.
    raw(`${LIME} rg ${MARGIN_LEFT} 719 ${CONTENT_RIGHT - MARGIN_LEFT} 3 re f`);
    raw(`${GRAPHITE} rg`);
    if (imageId && imageSize) {
      const maxW = 155;
      const maxH = 52;
      const scale = Math.min(maxW / imageSize.width, maxH / imageSize.height);
      const w = imageSize.width * scale;
      const h = imageSize.height * scale;
      raw(
        `q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} ${MARGIN_LEFT} ${(PAGE_HEIGHT - MARGIN_TOP + 13 - h).toFixed(2)} cm /Logo Do Q`,
      );
    } else {
      t(MARGIN_LEFT, 775, "Menu Flow", 16, true);
    }
    tRight(CONTENT_RIGHT, 778, report.developmentFee ? "TAXA DE DESENVOLVIMENTO" : "RELATÓRIO DE SERVIÇOS", report.developmentFee ? 12 : 14, true);
    raw(`${MUTED} rg`);
    tRight(CONTENT_RIGHT, 761, report.reportNumber, 8, true);
    line(710, true);
    raw(`${GRAPHITE} rg`);

    let y = 684;
    if (page === 0) {
      t(MARGIN_LEFT, y, "IDENTIFICAÇÃO DO RELATÓRIO", 11, true);
      y -= 21;
      t(MARGIN_LEFT, y, `Relatório: ${report.reportNumber}`, 10, true);
      tRight(
        CONTENT_RIGHT,
        y,
        `Emissão: ${date(report.generatedAt, report.timezone)}`,
        10,
      );
      y -= 18;
      t(
        MARGIN_LEFT,
        y,
        `Estabelecimento: ${report.restaurantSnapshot.tradeName || report.restaurantSnapshot.name}`,
        10,
      );
      y -= 18;
      const registration = [
        report.restaurantSnapshot.cnpj && `CNPJ: ${report.restaurantSnapshot.cnpj}`,
        [report.restaurantSnapshot.city, report.restaurantSnapshot.state]
          .filter(Boolean)
          .join(" - "),
      ]
        .filter(Boolean)
        .join(" | ");
      if (registration) t(MARGIN_LEFT, y, registration, 9);
      tRight(
        CONTENT_RIGHT,
        y,
        `Período: ${date(report.periodStart, report.timezone)} a ${date(report.periodEnd, report.timezone)}`,
        9,
      );
      y -= 24;
      line(y);
      y -= 22;

      t(MARGIN_LEFT, y, report.developmentFee ? "REPASSE SEMANAL" : "TAXAS DE SERVIÇO MENU FLOW", 11, true);
      y -= 18;
      t(
        MARGIN_LEFT,
        y,
        report.developmentFee ? "Taxas recebidas e ajustes registrados no período." : "Valores das taxas de serviço cobradas dos clientes nos pedidos concluídos",
        9,
      );
      y -= 14;
      t(MARGIN_LEFT, y, report.developmentFee && report.dueDate ? `Vencimento: ${date(report.dueDate, report.timezone)} | ${report.settlementStatus === "PAID" ? "Pago/compensado" : report.settlementStatus === "OPEN" ? "Em aberto" : report.settlementStatus === "OVERDUE" ? "Vencido" : "Aguardando pagamento"}` : "e repassadas ao Menu Flow no período informado.", 9);
      y -= 20;
      t(MARGIN_LEFT, y, `Pedidos concluídos: ${report.orderCount}`, 9);
      tRight(
        CONTENT_RIGHT,
        y,
        `Subtotal das taxas: ${money(report.serviceFeeTotalCents)}`,
        9,
        true,
      );
      y -= 26;
    } else {
      t(MARGIN_LEFT, y, "DETALHAMENTO DOS PEDIDOS - CONTINUAÇÃO", 10, true);
      y -= 24;
    }

    // Cabeçalho da tabela repetido em todas as páginas.
    raw(`${ICE} rg ${MARGIN_LEFT} ${y - 7} ${CONTENT_RIGHT - MARGIN_LEFT} 20 re f`);
    raw(`${GRAPHITE} rg`);
    t(MARGIN_LEFT + 6, y, "PEDIDO", 7.5, true);
    t(MARGIN_LEFT + 82, y, "DATA", 7.5, true);
    t(MARGIN_LEFT + 145, y, "HORA", 7.5, true);
    t(MARGIN_LEFT + 190, y, "MODALIDADE", 7.5, true);
    t(MARGIN_LEFT + 276, y, report.developmentFee ? "TOTAL PEDIDO" : "VALOR PAGO", 7.5, true);
    t(MARGIN_LEFT + 380, y, "TAXA", 7.5, true);
    y -= 8;
    line(y);
    y -= 15;

    for (const item of rows) {
      t(MARGIN_LEFT, y, item.orderNumber, 8);
      t(MARGIN_LEFT + 82, y, date(item.completedAt, report.timezone), 8);
      t(MARGIN_LEFT + 145, y, time(item.completedAt, report.timezone), 8);
      t(
        MARGIN_LEFT + 190,
        y,
        item.fulfillment === "DELIVERY" ? "Entrega" : item.fulfillment === "TABLE" ? "Mesa / salão" : "Retirada",
        8,
      );
      tRight(MARGIN_LEFT + 365, y, money(item.orderTotalCents), 8);
      tRight(CONTENT_RIGHT, y, money(item.feeCents), 8);
      y -= 17;
    }

    if (page === pages - 1) {
      y = Math.max(y - 8, 255);
      line(y);
      y -= 23;
      t(MARGIN_LEFT, y, "RESUMO FINANCEIRO", 11, true);
      y -= 21;
      t(MARGIN_LEFT + 155, y, report.developmentFee ? "Taxas e ajustes" : "Taxas de serviço Menu Flow", 9);
      tRight(CONTENT_RIGHT, y, money(report.serviceFeeTotalCents), 10, true);
      y -= 18;
      t(MARGIN_LEFT + 155, y, "Mensalidade Menu Flow", 9);
      tRight(
        CONTENT_RIGHT,
        y,
        report.includeMonthlyFee ? money(report.monthlyFeeCents) : "Não incluída",
        10,
        true,
      );
      y -= 27;
      raw(`${EMERALD} rg`);
      t(MARGIN_LEFT + 155, y, report.developmentFee && report.totalCents < 0 ? "CRÉDITO" : "TOTAL A PAGAR", 13, true);
      tRight(CONTENT_RIGHT, y, money(report.totalCents), 13, true);
      raw(`${GRAPHITE} rg`);
      y -= 31;
      line(y);
      y -= 22;
      if (report.developmentFee && (report.totalCents <= 0 || report.settlementStatus === "PAID" || report.settlementStatus === "OPEN")) {
        t(MARGIN_LEFT, y, report.totalCents < 0 ? "CRÉDITO — consulte a administração para compensação." : report.settlementStatus === "PAID" ? "Repasse já confirmado." : report.settlementStatus === "OPEN" ? "Período em aberto; aguarde o fechamento." : "Não há valor a pagar.", 9, true);
      } else {
      t(MARGIN_LEFT, y, "DADOS PARA PAGAMENTO", 11, true);
      y -= 19;
      t(MARGIN_LEFT, y, "Pagamento via PIX", 9, true);
      y -= 16;
      t(
        MARGIN_LEFT,
        y,
        `Favorecido: ${report.paymentSnapshot?.pixReceiverName || "Não informado"}`,
        9,
      );
      y -= 16;
      t(
        MARGIN_LEFT,
        y,
        `Chave PIX: ${report.paymentSnapshot?.pixKey || "Não informada"}`,
        9,
      );
      }
    }

    // Rodapé discreto dentro da margem inferior.
    raw(`${MUTED} rg`);
    line(MARGIN_BOTTOM - 4);
    t(MARGIN_LEFT, 37, "Menu Flow · Seu negócio em movimento.", 7);
    tRight(CONTENT_RIGHT, 37, report.reportNumber, 7);

    const stream = Buffer.concat(out);
    contents.push(
      add(
        Buffer.concat([
          Buffer.from(`<< /Length ${stream.length} >>\nstream\n`),
          stream,
          Buffer.from("endstream"),
        ]),
      ),
    );
    pageIds.push(add(""));
  }

  const pagesId = add("");
  pageIds.forEach(
    (id, n) =>
      (objects[id - 1] =
        `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Resources << /Font << /F ${font} 0 R /B ${bold} 0 R >>${imageId ? ` /XObject << /Logo ${imageId} 0 R >>` : ""} >> /Contents ${contents[n]} 0 R >>`),
  );
  objects[pagesId - 1] =
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages} >>`;
  const catalog = add(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);

  const chunks = [Buffer.from("%PDF-1.4\n%MENUFLOW\n")];
  const offsets = [0];
  let offset = chunks[0].length;
  objects.forEach((obj, i) => {
    offsets.push(offset);
    const body = Buffer.isBuffer(obj) ? obj : Buffer.from(obj);
    const chunk = Buffer.concat([
      Buffer.from(`${i + 1} 0 obj\n`),
      body,
      Buffer.from("\nendobj\n"),
    ]);
    chunks.push(chunk);
    offset += chunk.length;
  });

  const xref = offset;
  let table = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++)
    table += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  chunks.push(
    Buffer.from(
      `${table}trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF`,
    ),
  );
  return Buffer.concat(chunks);
}

type MerchantSalesReportPdf = {
  periodStart: Date | string;
  periodEnd: Date | string;
  timezone: string;
  restaurantSnapshot?: { name?: string; tradeName?: string; cnpj?: string; city?: string; state?: string };
  salesMetrics: {
    completedOrders: number;
    orderTickets?: number;
    tableSessions?: number;
    grossRevenueCents: number;
    grossOrderVolumeCents: number;
    totalReceivedCents?: number;
    developmentFeeTotalCents?: number;
    averageTicketCents: number;
    cancelledOrders: number;
    serviceFeeTotalCents?: number;
  };
  details: {
    subtotalCents: number;
    deliveryFeesCents: number;
    serviceFeeTotalCents?: number;
    discountsCents: number;
    products: Array<{ productName: string; quantity: number; productRevenueCents: number }>;
    categories?: Array<{ categoryName: string; quantity: number; salesCents: number }>;
    paymentMethods: Array<{ method: string; transactions?: number; orders?: number; salesCents: number }>;
    fulfillments: Array<{ fulfillment: string; orders: number; salesCents: number }>;
    daily: Array<{ date: string; orders: number; salesCents: number }>;
    waiters?: Array<{ waiterName: string; tables: number; orders: number; subtotalCents: number; serviceFeeCents: number; discountCents: number; salesCents: number }>;
    cancellations?: Array<{ orderNumber: string; fulfillment: string; amountCents: number; reason: string; date: string | Date }>;
    cash?: {
      summary?: { openingCents: number; suppliesCents: number; withdrawalsCents: number; salesCents: number; cashSalesCents: number; pixSalesCents: number; creditSalesCents: number; debitSalesCents: number; expectedCashCents: number; declaredCashCents: number; differenceCents: number };
      shifts?: Array<{ status: string; openedAt: string | Date; openedByName: string; differenceCents: number }>;
    };
  };
};

type SalesPdfLine =
  | { kind: "section"; title: string }
  | { kind: "metric"; label: string; value: string; strong?: boolean }
  | { kind: "tableHeader"; first: string; second: string; third: string }
  | { kind: "tableRow"; first: string; second: string; third: string; strong?: boolean }
  | { kind: "space"; height?: number };

const salesPaymentLabel = (method: string) => {
  const labels: Record<string, string> = {
    CASH: "Dinheiro",
    PIX: "PIX",
    CREDIT_CARD: "Cartão de crédito",
    DEBIT_CARD: "Cartão de débito",
    ONLINE: "Pagamento online",
  };
  return labels[method] ?? method;
};

const clipPdfText = (value: unknown, max = 48) => {
  const text = Array.from(normalizePdfText(value))
    .map((char) => {
      const code = char.codePointAt(0)!;
      return code <= 0xff || cp1252[code] !== undefined ? char : "?";
    })
    .join("");
  return text.length <= max ? text : `${text.slice(0, Math.max(1, max - 1))}…`;
};

export function renderMerchantSalesReportPdf(report: MerchantSalesReportPdf, logo?: Buffer) {
  const snapshot = report.restaurantSnapshot ?? {};
  const businessName = snapshot.tradeName || snapshot.name || "Estabelecimento";
  const location = [snapshot.city, snapshot.state].filter(Boolean).join(" - ");
  const emittedAt = new Date();

  const lines: SalesPdfLine[] = [
    { kind: "section", title: "IDENTIFICAÇÃO DO RELATÓRIO" },
    { kind: "metric", label: "Estabelecimento", value: String(businessName), strong: true },
    ...(snapshot.cnpj ? [{ kind: "metric", label: "CNPJ", value: String(snapshot.cnpj) } as SalesPdfLine] : []),
    ...(location ? [{ kind: "metric", label: "Localidade", value: location } as SalesPdfLine] : []),
    { kind: "metric", label: "Período", value: `${date(report.periodStart, report.timezone)} a ${date(report.periodEnd, report.timezone)}` },
    { kind: "metric", label: "Emissão", value: `${date(emittedAt, report.timezone)} ${time(emittedAt, report.timezone)}` },
    { kind: "space", height: 8 },
    { kind: "section", title: "RESUMO FINANCEIRO" },
    { kind: "metric", label: "Pedidos concluídos", value: String(report.salesMetrics.completedOrders) },
    { kind: "metric", label: "Faturamento de vendas", value: money(report.salesMetrics.grossRevenueCents), strong: true },
    { kind: "metric", label: "Taxa de serviço do salão", value: money(report.salesMetrics.serviceFeeTotalCents ?? report.details.serviceFeeTotalCents ?? 0) },
    { kind: "metric", label: "Taxa de desenvolvimento", value: money(report.salesMetrics.developmentFeeTotalCents ?? 0) },
    { kind: "metric", label: "Total com taxas", value: money(report.salesMetrics.totalReceivedCents ?? report.salesMetrics.grossOrderVolumeCents), strong: true },
    { kind: "metric", label: "Ticket médio", value: money(report.salesMetrics.averageTicketCents) },
    { kind: "metric", label: "Pedidos cancelados", value: String(report.salesMetrics.cancelledOrders) },
    { kind: "metric", label: "Taxas de entrega", value: money(report.details.deliveryFeesCents) },
    { kind: "metric", label: "Descontos concedidos", value: money(report.details.discountsCents) },
    { kind: "space", height: 8 },
    { kind: "section", title: "PRODUTOS VENDIDOS" },
    { kind: "tableHeader", first: "PRODUTO", second: "QUANTIDADE", third: "VALOR" },
    ...report.details.products.map((item) => ({
      kind: "tableRow" as const,
      first: item.productName || "Produto",
      second: String(item.quantity),
      third: money(item.productRevenueCents),
    })),
    ...(report.details.products.length ? [] : [{ kind: "tableRow", first: "Nenhum produto vendido no período", second: "-", third: "-" } as SalesPdfLine]),
    { kind: "tableRow", first: "Subtotal dos produtos", second: "", third: money(report.details.subtotalCents), strong: true },
    { kind: "space", height: 8 },
    { kind: "section", title: "FORMAS DE PAGAMENTO" },
    { kind: "tableHeader", first: "FORMA", second: "TRANSAÇÕES", third: "FATURAMENTO" },
    ...report.details.paymentMethods.map((item) => ({ kind: "tableRow" as const, first: salesPaymentLabel(item.method), second: String(item.transactions ?? item.orders ?? 0), third: money(item.salesCents) })),
    ...(report.details.paymentMethods.length ? [] : [{ kind: "tableRow", first: "Sem dados", second: "-", third: "-" } as SalesPdfLine]),
    { kind: "space", height: 8 },
    { kind: "section", title: "CATEGORIAS" },
    { kind: "tableHeader", first: "CATEGORIA", second: "ITENS", third: "FATURAMENTO" },
    ...(report.details.categories ?? []).map((item) => ({ kind: "tableRow" as const, first: item.categoryName, second: String(item.quantity), third: money(item.salesCents) })),
    ...((report.details.categories ?? []).length ? [] : [{ kind: "tableRow", first: "Sem dados", second: "-", third: "-" } as SalesPdfLine]),
    { kind: "space", height: 8 },
    { kind: "section", title: "GARÇONS E TAXA DE SERVIÇO" },
    { kind: "tableHeader", first: "GARÇOM", second: "MESAS", third: "TAXA DE SERVIÇO" },
    ...(report.details.waiters ?? []).map((item) => ({ kind: "tableRow" as const, first: item.waiterName, second: String(item.tables), third: money(item.serviceFeeCents) })),
    ...((report.details.waiters ?? []).length ? [] : [{ kind: "tableRow", first: "Sem dados de salão", second: "-", third: "-" } as SalesPdfLine]),
    { kind: "space", height: 8 },
    { kind: "section", title: "CAIXA" },
    { kind: "metric", label: "Vendas registradas no caixa", value: money(report.details.cash?.summary?.salesCents ?? 0) },
    { kind: "metric", label: "Vendas em dinheiro", value: money(report.details.cash?.summary?.cashSalesCents ?? 0) },
    { kind: "metric", label: "Suprimentos", value: money(report.details.cash?.summary?.suppliesCents ?? 0) },
    { kind: "metric", label: "Sangrias", value: money(report.details.cash?.summary?.withdrawalsCents ?? 0) },
    { kind: "metric", label: "Diferença nos fechamentos", value: money(report.details.cash?.summary?.differenceCents ?? 0) },
    { kind: "space", height: 8 },
    { kind: "section", title: "CANAIS DE VENDA" },
    { kind: "tableHeader", first: "MODALIDADE", second: "PEDIDOS", third: "FATURAMENTO" },
    ...report.details.fulfillments.map((item) => ({ kind: "tableRow" as const, first: item.fulfillment === "DELIVERY" ? "Entrega" : item.fulfillment === "TABLE" ? "Mesa / salão" : "Retirada", second: String(item.orders), third: money(item.salesCents) })),
    ...(report.details.fulfillments.length ? [] : [{ kind: "tableRow", first: "Sem dados", second: "-", third: "-" } as SalesPdfLine]),
    { kind: "space", height: 8 },
    { kind: "section", title: "VENDAS POR DIA" },
    { kind: "tableHeader", first: "DATA", second: "PEDIDOS", third: "FATURAMENTO" },
    ...report.details.daily.map((item) => ({ kind: "tableRow" as const, first: date(`${item.date}T12:00:00Z`, report.timezone), second: String(item.orders), third: money(item.salesCents) })),
    ...(report.details.daily.length ? [] : [{ kind: "tableRow", first: "Sem dados", second: "-", third: "-" } as SalesPdfLine]),
    { kind: "space", height: 8 },
    { kind: "section", title: "FECHAMENTOS DE CAIXA" },
    { kind: "tableHeader", first: "ABERTURA / OPERADOR", second: "STATUS", third: "DIFERENÇA" },
    ...(report.details.cash?.shifts ?? []).map((item) => ({ kind: "tableRow" as const, first: `${date(item.openedAt, report.timezone)} - ${item.openedByName}`, second: item.status === "OPEN" ? "Aberto" : "Fechado", third: money(item.differenceCents) })),
    ...((report.details.cash?.shifts ?? []).length ? [] : [{ kind: "tableRow", first: "Sem turnos no período", second: "-", third: "-" } as SalesPdfLine]),
    { kind: "space", height: 8 },
    { kind: "section", title: "CANCELAMENTOS E RECUSAS" },
    { kind: "tableHeader", first: "PEDIDO / MOTIVO", second: "CANAL", third: "VALOR" },
    ...(report.details.cancellations ?? []).map((item) => ({ kind: "tableRow" as const, first: `${item.orderNumber} - ${item.reason}`, second: item.fulfillment === "DELIVERY" ? "Entrega" : item.fulfillment === "TABLE" ? "Mesa" : "Retirada", third: money(item.amountCents) })),
    ...((report.details.cancellations ?? []).length ? [] : [{ kind: "tableRow", first: "Sem cancelamentos no período", second: "-", third: "-" } as SalesPdfLine]),
  ];

  return renderRows(lines, report, String(businessName), "RELATÓRIO DE FATURAMENTO", logo);
}

type CourierPdfEntry={number:string;name:string;type:string;amount:number;paidAt?:Date|null;at:Date;driver?:unknown;paymentBatchId?:unknown};
type CourierPdfReceipt={id:string;paidAt:Date;count:number;name:string};
type CourierPdfStats={driver:string;name:string;completed:number;fees:number};
export function renderCourierPdf(name:string, timezone:string, periodStart:Date, periodEnd:Date,
  entries: CourierPdfEntry[], fees?:number, receipt?:CourierPdfReceipt,stats:CourierPdfStats[]=[]){
  const total=entries.reduce((n,e)=>n+e.amount,0);
  const paid=entries.reduce((n,e)=>n+(e.paidAt?e.amount:0),0);
  const lines: SalesPdfLine[]=[{kind:'section',title:receipt?'REGISTRO DE REPASSE':'RESUMO DO PERÍODO'}];
  if(receipt)lines.push({kind:'metric',label:'Entregador',value:receipt.name},
    {kind:'metric',label:'Identificador',value:receipt.id},{kind:'metric',label:'Registrado em',value:new Intl.DateTimeFormat('pt-BR',{timeZone:timezone||'America/Sao_Paulo',dateStyle:'short',timeStyle:'short'}).format(receipt.paidAt)},
    {kind:'metric',label:'Lançamentos confirmados',value:String(receipt.count)},
    {kind:'metric',label:'Registro manual (não comprovante bancário)',value:money(total),strong:true});
  if(fees!=null)lines.push({kind:'metric',label:'Taxas de entrega',value:money(fees)},
    {kind:'metric',label:'Taxas menos repasses',value:money(fees-total)});
  lines.push({kind:'metric',label:'Repasses',value:money(total),strong:true},
    {kind:'metric',label:'Pagos',value:money(paid)},{kind:'metric',label:'Pendentes',value:money(total-paid)});
  const groups=new Map<string,CourierPdfEntry[]>();
  for(const e of entries){const key=e.driver!=null?String(e.driver):e.name;
    const rows=groups.get(key)??[];rows.push(e);groups.set(key,rows);}
  const statsByDriver=new Map(stats.map(s=>[s.driver,s]));
  for(const s of stats)if(!groups.has(s.driver))groups.set(s.driver,[]);
  const labelFor=(key:string,rows:CourierPdfEntry[])=>rows[0]?.name||statsByDriver.get(key)?.name||'Entregador';
  if(stats.length)lines.push({kind:'metric',label:'Entregas concluídas',value:String(stats.reduce((n,s)=>n+s.completed,0))});
  const sorted=[...groups.entries()].sort((a,b)=>labelFor(a[0],a[1]).localeCompare(labelFor(b[0],b[1]),'pt-BR')||a[0].localeCompare(b[0]));
  if(!sorted.length)lines.push({kind:'section',title:'EXTRATO'},{kind:'metric',label:'Nenhum lançamento no período',value:'-'});
  for(const [key,rows] of sorted){
    const subtotal=rows.reduce((n,e)=>n+e.amount,0),settled=rows.reduce((n,e)=>n+(e.paidAt?e.amount:0),0);
    const stat=statsByDriver.get(key);
    const label=labelFor(key,rows)+(rows[0]?.driver!=null||stat?' · '+key.slice(-8):'');
    lines.push({kind:'section',title:clipPdfText(label.toUpperCase(),65)},
      ...(stat?[{kind:'metric' as const,label:'Entregas concluídas / taxas',value:stat.completed+' / '+money(stat.fees)}]:[]),
      {kind:'metric',label:'Lançamentos por entrega / diárias',value:rows.filter(e=>e.type==='RIDE').length+' / '+rows.filter(e=>e.type==='DAILY').length},
      {kind:'metric',label:'Total do entregador',value:money(subtotal),strong:true},
      {kind:'metric',label:'Pago',value:money(settled)},{kind:'metric',label:'Pendente',value:money(subtotal-settled)},
      {kind:'tableHeader',first:'DATA / ENTREGA',second:'PAGAMENTO',third:'REPASSE'});
    if(!rows.length)lines.push({kind:'tableRow',first:'Sem repasses neste período',second:'-',third:'-'});
    for(const e of rows)lines.push({kind:'tableRow',first:[date(e.at,timezone),e.type==='DAILY'?'Diária':'#'+e.number].join(' · '),
      second:e.paidAt?date(e.paidAt,timezone):'Pendente',third:money(e.amount)});
  }
  return renderRows(lines,{timezone,periodStart,periodEnd},name,receipt?'REGISTRO DE REPASSE':'ENTREGAS E REPASSES');
}

function renderRows(lines:SalesPdfLine[],report:Pick<MerchantSalesReportPdf,'periodStart'|'periodEnd'|'timezone'>,businessName:string,title:string,logo?:Buffer){
  const height = (line: SalesPdfLine) => line.kind === "section" ? 28 : line.kind === "space" ? (line.height ?? 8) : line.kind === "tableHeader" ? 23 : 19;
  const BODY_TOP = 690;
  const BODY_BOTTOM = 82;
  const pages: SalesPdfLine[][] = [[]];
  const pageCapacity = BODY_TOP - BODY_BOTTOM;
  let used = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (line.kind === "section") {
      let blockHeight = 0;
      for (let cursor = index; cursor < lines.length; cursor++) {
        if (cursor > index && lines[cursor].kind === "section") break;
        blockHeight += height(lines[cursor]);
      }
      if (blockHeight <= pageCapacity && used > 0 && used + blockHeight > pageCapacity) {
        pages.push([]);
        used = 0;
      }
    }
    const h = height(line);
    if (used + h > pageCapacity && pages[pages.length - 1].length) {
      pages.push([]);
      used = 0;
    }
    pages[pages.length - 1].push(line);
    used += h;
  }

  const objects: Array<Buffer | string> = [];
  const add = (value: Buffer | string) => { objects.push(value); return objects.length; };
  const font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  const bold = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");

  let imageId: number | undefined;
  let imageSize: { width: number; height: number } | undefined;
  let maskId: number | undefined;
  if (logo) {
    const image = pngImage(logo);
    imageSize = image;
    if (image.alpha) {
      maskId = add(Buffer.concat([
        Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${image.alpha.length} >>\nstream\n`),
        image.alpha,
        Buffer.from("\nendstream"),
      ]));
    }
    imageId = add(Buffer.concat([
      Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode${maskId ? ` /SMask ${maskId} 0 R` : ""} /Length ${image.rgb.length} >>\nstream\n`),
      image.rgb,
      Buffer.from("\nendstream"),
    ]));
  }

  const pageIds: number[] = [];
  const contents: number[] = [];
  pages.forEach((pageLines, pageIndex) => {
    const out: Buffer[] = [];
    const raw = (value: string) => out.push(Buffer.from(value + "\n", "ascii"));
    const t = (x: number, y: number, value: unknown, size = 9, isBold = false) => {
      out.push(Buffer.from(`BT /${isBold ? "B" : "F"} ${size} Tf ${x} ${y} Td (`, "ascii"), encodeWinAnsi(value), Buffer.from(") Tj ET\n", "ascii"));
    };
    const tRight = (right: number, y: number, value: unknown, size = 9, isBold = false) => t(Math.max(MARGIN_LEFT, right - approximateWidth(value, size, isBold)), y, value, size, isBold);
    const line = (y: number, branded = false) => raw(`${branded ? EMERALD : BORDER} RG ${MARGIN_LEFT} ${y} m ${CONTENT_RIGHT} ${y} l S`);

    raw(`${MUTED} rg`);
    tRight(CONTENT_RIGHT, PAGE_HEIGHT - 35, `Página ${pageIndex + 1} de ${pages.length}`, 8);
    raw(`${LIME} rg ${MARGIN_LEFT} 719 ${CONTENT_RIGHT - MARGIN_LEFT} 3 re f`);
    raw(`${GRAPHITE} rg`);
    if (imageId && imageSize) {
      const maxW = 155;
      const maxH = 52;
      const scale = Math.min(maxW / imageSize.width, maxH / imageSize.height);
      const w = imageSize.width * scale;
      const h = imageSize.height * scale;
      raw(`q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} ${MARGIN_LEFT} ${(PAGE_HEIGHT - MARGIN_TOP + 13 - h).toFixed(2)} cm /Logo Do Q`);
    } else {
      t(MARGIN_LEFT, 775, "Menu Flow", 16, true);
    }
    tRight(CONTENT_RIGHT, 778, title, 13, true);
    raw(`${MUTED} rg`);
    tRight(CONTENT_RIGHT, 760, clipPdfText(businessName, 38), 8, true);
    line(710, true);
    raw(`${GRAPHITE} rg`);

    let y = BODY_TOP;
    for (const entry of pageLines) {
      if (entry.kind === "space") {
        y -= entry.height ?? 8;
        continue;
      }
      if (entry.kind === "section") {
        raw(`${EMERALD} rg`);
        t(MARGIN_LEFT, y, entry.title, 10.5, true);
        raw(`${GRAPHITE} rg`);
        y -= 9;
        line(y, true);
        y -= 19;
        continue;
      }
      if (entry.kind === "metric") {
        t(MARGIN_LEFT, y, clipPdfText(entry.label, 46), 9, entry.strong ?? false);
        tRight(CONTENT_RIGHT, y, clipPdfText(entry.value, 48), 9, entry.strong ?? false);
        y -= 19;
        continue;
      }
      if (entry.kind === "tableHeader") {
        raw(`${ICE} rg ${MARGIN_LEFT} ${y - 7} ${CONTENT_RIGHT - MARGIN_LEFT} 20 re f`);
        raw(`${MUTED} rg`);
        t(MARGIN_LEFT + 6, y, entry.first, 7.5, true);
        tRight(MARGIN_LEFT + 330, y, entry.second, 7.5, true);
        tRight(CONTENT_RIGHT, y, entry.third, 7.5, true);
        y -= 8;
        line(y);
        raw(`${GRAPHITE} rg`);
        y -= 15;
        continue;
      }
      t(MARGIN_LEFT, y, clipPdfText(entry.first, 43), 8.5, entry.strong ?? false);
      tRight(MARGIN_LEFT + 330, y, clipPdfText(entry.second, 16), 8.5, entry.strong ?? false);
      tRight(CONTENT_RIGHT, y, clipPdfText(entry.third, 22), 8.5, entry.strong ?? false);
      y -= 19;
    }

    raw(`${MUTED} rg`);
    line(MARGIN_BOTTOM - 4);
    t(MARGIN_LEFT, 37, "Menu Flow · Seu negócio em movimento.", 7);
    tRight(CONTENT_RIGHT, 37, `${date(report.periodStart, report.timezone)} a ${date(report.periodEnd, report.timezone)}`, 7);

    const stream = Buffer.concat(out);
    contents.push(add(Buffer.concat([Buffer.from(`<< /Length ${stream.length} >>\nstream\n`), stream, Buffer.from("endstream")])));
    pageIds.push(add(""));
  });

  const pagesId = add("");
  pageIds.forEach((id, index) => {
    objects[id - 1] = `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Resources << /Font << /F ${font} 0 R /B ${bold} 0 R >>${imageId ? ` /XObject << /Logo ${imageId} 0 R >>` : ""} >> /Contents ${contents[index]} 0 R >>`;
  });
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  const catalog = add(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  const chunks = [Buffer.from("%PDF-1.4\n%MENUFLOW\n")];
  const offsets = [0];
  let offset = chunks[0].length;
  objects.forEach((object, index) => {
    offsets.push(offset);
    const body = Buffer.isBuffer(object) ? object : Buffer.from(object);
    const chunk = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), body, Buffer.from("\nendobj\n")]);
    chunks.push(chunk);
    offset += chunk.length;
  });
  const xref = offset;
  let table = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let index = 1; index < offsets.length; index++) table += `${String(offsets[index]).padStart(10, "0")} 00000 n \n`;
  chunks.push(Buffer.from(`${table}trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF`));
  return Buffer.concat(chunks);
}

type BillingInvoicePdfInput = {
  period: string;
  createdAt?: Date | string;
  periodStart: Date | string;
  periodEnd: Date | string;
  completedOrderCount: number;
  revenueCents: number;
  amountCents: number;
  status: string;
  dueDate?: Date | string;
  pricingSnapshot?: {
    tier?: { minRevenueCents?: number; maxRevenueCents?: number | null; amountCents?: number };
    billingBasis?: string;
  };
  restaurantSnapshot: { name?: string; tradeName?: string; cnpj?: string; city?: string; state?: string };
  planName?: string;
  paymentSnapshot?: { pixReceiverName?: string; pixKey?: string };
  timezone?: string;
};

function invoiceStatusLabel(status: string) {
  return ({ OPEN: "Pendente", PAID: "Pago", OVERDUE: "Vencido", WAIVED: "Isento", CANCELLED: "Cancelado" } as Record<string, string>)[status] ?? status;
}

function invoicePeriodLabel(period: string) {
  const [year, month] = period.split("-").map(Number);
  return normalizePdfText(new Intl.DateTimeFormat("pt-BR", { month: "long", year: "numeric" }).format(new Date(year, month - 1, 1)));
}

export function renderBillingInvoicePdf(invoice: BillingInvoicePdfInput, logo?: Buffer) {
  const objects: Array<Buffer | string> = [];
  const add = (value: Buffer | string) => { objects.push(value); return objects.length; };
  const font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  const bold = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");

  let imageId: number | undefined;
  let imageSize: { width: number; height: number } | undefined;
  let maskId: number | undefined;
  if (logo) {
    const image = pngImage(logo);
    imageSize = image;
    if (image.alpha) {
      maskId = add(Buffer.concat([
        Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${image.alpha.length} >>\nstream\n`),
        image.alpha,
        Buffer.from("\nendstream"),
      ]));
    }
    imageId = add(Buffer.concat([
      Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode${maskId ? ` /SMask ${maskId} 0 R` : ""} /Length ${image.rgb.length} >>\nstream\n`),
      image.rgb,
      Buffer.from("\nendstream"),
    ]));
  }

  const out: Buffer[] = [];
  const raw = (value: string) => out.push(Buffer.from(value + "\n", "ascii"));
  const t = (x: number, y: number, value: unknown, size = 10, isBold = false) => {
    out.push(Buffer.from(`BT /${isBold ? "B" : "F"} ${size} Tf ${x} ${y} Td (`, "ascii"), encodeWinAnsi(value), Buffer.from(") Tj ET\n", "ascii"));
  };
  const tRight = (right: number, y: number, value: unknown, size = 10, isBold = false) => t(Math.max(MARGIN_LEFT, right - approximateWidth(value, size, isBold)), y, value, size, isBold);
  const line = (y: number, branded = false) => raw(`${branded ? EMERALD : BORDER} RG ${MARGIN_LEFT} ${y} m ${CONTENT_RIGHT} ${y} l S`);
  const box = (x: number, y: number, w: number, h: number, fill: string) => raw(`${fill} rg ${x} ${y} ${w} ${h} re f`);

  const tz = invoice.timezone || "America/Sao_Paulo";
  const restaurant = invoice.restaurantSnapshot || {};
  const businessName = restaurant.tradeName || restaurant.name || "Estabelecimento";
  const tier = invoice.pricingSnapshot?.tier;
  const tierLabel = tier
    ? tier.maxRevenueCents == null
      ? `Acima de ${money(Math.max(0, Number(tier.minRevenueCents ?? 0) - 1))}`
      : `${money(Number(tier.minRevenueCents ?? 0))} a ${money(Number(tier.maxRevenueCents ?? 0))}`
    : "Faixa por faturamento";

  // Cabeçalho institucional
  box(0, PAGE_HEIGHT - 8, PAGE_WIDTH, 8, GRAPHITE);
  box(MARGIN_LEFT, 717, CONTENT_RIGHT - MARGIN_LEFT, 3, LIME);
  if (imageId && imageSize) {
    const maxW = 145, maxH = 54;
    const scale = Math.min(maxW / imageSize.width, maxH / imageSize.height);
    const w = imageSize.width * scale, h = imageSize.height * scale;
    raw(`q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} ${MARGIN_LEFT} ${(774 - h / 2).toFixed(2)} cm /Logo Do Q`);
  } else {
    raw(`${GRAPHITE} rg`);
    t(MARGIN_LEFT, 775, "Menu Flow", 18, true);
  }
  raw(`${GRAPHITE} rg`);
  tRight(CONTENT_RIGHT, 786, "MENSALIDADE MENU FLOW", 14, true);
  tRight(CONTENT_RIGHT, 764, `Referência: ${invoicePeriodLabel(invoice.period)}`, 9);
  tRight(CONTENT_RIGHT, 746, `Status: ${invoiceStatusLabel(invoice.status)}`, 9, true);
  raw(`${GRAPHITE} rg`);

  // Estabelecimento
  t(MARGIN_LEFT, 670, businessName, 15, true);
  let y = 651;
  if (restaurant.cnpj) { t(MARGIN_LEFT, y, `CNPJ: ${restaurant.cnpj}`, 9); y -= 16; }
  const location = [restaurant.city, restaurant.state].filter(Boolean).join(" / ");
  if (location) { t(MARGIN_LEFT, y, location, 9); y -= 16; }
  line(617, true);

  // Resumo da cobrança
  raw(`${EMERALD} rg`);
  t(MARGIN_LEFT, 592, "RESUMO DA COBRANÇA", 10.5, true);
  raw(`${GRAPHITE} rg`);
  const rows: Array<[string, string, boolean?]> = [
    ["Faturamento considerado", money(invoice.revenueCents), true],
    ["Vendas consideradas", String(invoice.completedOrderCount)],
    ["Faixa aplicada", tierLabel],
    ["Plano", invoice.planName || "Menu Flow por faturamento"],
    ["Mensalidade", money(invoice.amountCents), true],
    ["Vencimento", invoice.dueDate ? date(invoice.dueDate, tz) : "A definir"],
  ];
  y = 566;
  for (const [label, value, strong] of rows) {
    t(MARGIN_LEFT, y, label, 9, Boolean(strong));
    tRight(CONTENT_RIGHT, y, value, 9, Boolean(strong));
    y -= 24;
  }

  // Destaque do total
  box(MARGIN_LEFT, 382, CONTENT_RIGHT - MARGIN_LEFT, 62, ICE);
  box(MARGIN_LEFT, 382, 4, 62, LIME);
  raw(`${GRAPHITE} rg`);
  t(MARGIN_LEFT + 16, 417, "VALOR DA MENSALIDADE", 9, true);
  tRight(CONTENT_RIGHT - 16, 403, money(invoice.amountCents), 20, true);
  raw(`${GRAPHITE} rg`);

  // Regra transparente
  raw(`${EMERALD} rg`);
  t(MARGIN_LEFT, 346, "COMO O VALOR FOI CALCULADO", 10.5, true);
  raw(`${GRAPHITE} rg`);
  t(MARGIN_LEFT, 323, "Base: produtos vendidos menos descontos no mês de referência.", 9);
  t(MARGIN_LEFT, 305, "Fora da base: entrega, serviço do garçom, taxa de desenvolvimento e cancelamentos.", 8.5);
  t(MARGIN_LEFT, 287, `Período apurado: ${date(invoice.periodStart, tz)} a ${date(invoice.periodEnd, tz)}.`, 8.5);

  // Pagamento
  raw(`${EMERALD} rg`);
  t(MARGIN_LEFT, 246, "DADOS PARA PAGAMENTO", 10.5, true);
  raw(`${GRAPHITE} rg`);
  t(MARGIN_LEFT, 222, `Favorecido: ${invoice.paymentSnapshot?.pixReceiverName || "Consulte o Menu Flow"}`, 9, true);
  t(MARGIN_LEFT, 202, `Chave PIX: ${invoice.paymentSnapshot?.pixKey || "Não informada"}`, 9);
  t(MARGIN_LEFT, 177, "Após a confirmação do pagamento, o status da mensalidade será atualizado no painel.", 8.5);

  line(102);
  raw(`${MUTED} rg`);
  t(MARGIN_LEFT, 78, "Menu Flow · Seu negócio em movimento.", 7.5, true);
  t(MARGIN_LEFT, 62, "Instagram: @menuflow_oficial", 7.5);
  tRight(CONTENT_RIGHT, 62, `Documento emitido em ${date(invoice.createdAt || new Date(), tz)}`, 7.5);

  const stream = Buffer.concat(out);
  const contentId = add(Buffer.concat([Buffer.from(`<< /Length ${stream.length} >>\nstream\n`), stream, Buffer.from("endstream")]));
  const pageId = add("");
  const pagesId = add("");
  objects[pageId - 1] = `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Resources << /Font << /F ${font} 0 R /B ${bold} 0 R >>${imageId ? ` /XObject << /Logo ${imageId} 0 R >>` : ""} >> /Contents ${contentId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageId} 0 R] /Count 1 >>`;
  const catalog = add(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  const chunks = [Buffer.from("%PDF-1.4\n%MENUFLOW\n")];
  const offsets = [0];
  let offset = chunks[0].length;
  objects.forEach((object, index) => {
    offsets.push(offset);
    const body = Buffer.isBuffer(object) ? object : Buffer.from(object);
    const chunk = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), body, Buffer.from("\nendobj\n")]);
    chunks.push(chunk);
    offset += chunk.length;
  });
  const xref = offset;
  let table = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let index = 1; index < offsets.length; index++) table += `${String(offsets[index]).padStart(10, "0")} 00000 n \n`;
  chunks.push(Buffer.from(`${table}trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF`));
  return Buffer.concat(chunks);
}
