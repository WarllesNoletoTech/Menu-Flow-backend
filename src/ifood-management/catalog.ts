import { BadGatewayException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { check, key, label } from './access';

type Product = {
  id: string;
  name: string;
  description?: string;
  imagePath?: string;
  optionGroups?: Array<{ id: string; min: number; max: number }>;
};
type Entry = { id: string; productId: string; status: string; price: { value: number } };
export type Flat = {
  item: Entry & { categoryId: string; type: string };
  products: Product[];
  options: Entry[];
  optionGroups: Array<{
    id: string;
    name: string;
    status: string;
    optionGroupType: string;
    optionIds: string[];
  }>;
};
export type NewProduct = {
  name: string;
  description?: string;
  imagePath?: string;
  price: number;
  status: string;
};
export type Change = { id: string; productId?: string; price?: number; status?: string };
function money(price: unknown, allowZero = false) {
  check(
    typeof price === 'number' &&
      Number.isSafeInteger(Math.round(price * 100)) &&
      price >= (allowZero ? 0 : 0.01) &&
      Number(price.toFixed(2)) === price,
    'Valor inválido. Informe reais com até duas casas decimais.',
  );
  return price;
}
function status(value: unknown) {
  check(value === 'AVAILABLE' || value === 'UNAVAILABLE', 'Disponibilidade inválida.');
  return value;
}
function image(path: unknown) {
  check(
    typeof path === 'string' &&
      path.length <= 512 &&
      /^[a-zA-Z0-9_./-]+$/.test(path) &&
      !path.includes('..') &&
      !path.startsWith('/'),
    'Use a foto enviada ao iFood.',
  );
  return path;
}
function description(value: unknown) {
  check(typeof value === 'string' && value.length <= 1000, 'A descrição deve ter até 1.000 caracteres.');
  return value.trim();
}
function product(input: NewProduct) {
  return {
    id: randomUUID(),
    name: label(input?.name),
    ...(input.description !== undefined ? { description: description(input.description) } : {}),
    ...(input.imagePath ? { imagePath: image(input.imagePath) } : {}),
  };
}
export function newItem(data: NewProduct & { categoryId: string }): Flat {
  const main = product(data);
  return {
    item: {
      id: randomUUID(),
      type: 'DEFAULT',
      categoryId: key(data.categoryId),
      productId: main.id,
      status: status(data.status),
      price: { value: money(data.price) },
    },
    products: [main],
    optionGroups: [],
    options: [],
  };
}
// Item IDs address /items/{id}/flat. Product IDs only link the product data.
type ListedItem = Partial<Entry> & {
  categoryId?: string;
  itemId?: string;
  name?: string;
  product?: Product;
  products?: Product[];
  item?: ListedItem;
};
export function categoryItems(raw: unknown, categoryId: string) {
  const response = raw as { categoryId?: string; items?: ListedItem[]; products?: Product[] } | null;
  const rows: ListedItem[] | undefined = Array.isArray(raw) ? raw : response?.items;
  if (!Array.isArray(rows) || (response?.categoryId && response.categoryId !== categoryId))
    throw new BadGatewayException('O iFood não retornou uma lista válida para esta categoria.');
  const products = new Map(
    Array.isArray(response?.products) ? response.products.map((p) => [p.id, p.name]) : [],
  );
  const result = rows.map((row) => {
    const entry = row?.item ?? row;
    const id = entry?.id ?? entry?.itemId;
    if (
      typeof id !== 'string' ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(id) ||
      (entry.categoryId && entry.categoryId !== categoryId)
    )
      throw new BadGatewayException('O iFood retornou um item sem identificação válida nesta categoria.');
    const product = entry.product ?? row.product;
    const productId = entry.productId ?? product?.id;
    const name =
      entry.name ?? row.name ?? product?.name ??
      row.products?.find((p) => p.id === productId)?.name ??
      (productId ? products.get(productId) : undefined);
    const price = typeof entry.price === 'number' ? entry.price : entry.price?.value;
    return {
      id,
      productId,
      name: typeof name === 'string' ? name.trim() : '',
      status: entry.status,
      price: typeof price === 'number' ? { value: price } : undefined,
    };
  });
  return [...new Map(result.map((row) => [row.id, row])).values()];
}

export function normalize(raw: Flat, id: string) {
  if (
    !raw?.item ||
    raw.item.id !== id ||
    !Array.isArray(raw.products) ||
    !raw.products.length ||
    !Array.isArray(raw.options ?? []) ||
    !Array.isArray(raw.optionGroups ?? [])
  )
    throw new BadGatewayException('O iFood retornou um item incompleto.');
  const { item, products } = raw,
    options = raw.options ?? [],
    optionGroups = raw.optionGroups ?? [];
  const candidates = products.filter((p) => !options.some((o) => o.productId === p.id));
  if (!item.productId && candidates.length === 1) item.productId = candidates[0].id;
  if (!products.some((p) => p.id === item.productId))
    throw new BadGatewayException('Produto principal não identificado.');
  return { item, products, options, optionGroups };
}
// Only allow structural edits. Existing prices, status, IDs and channel overrides come from the remote snapshot.
export function editItem(
  flat: Flat,
  change: {
    productId?: string;
    name: string;
    description?: string;
    imagePath?: string;
    options?: NewProduct[];
  },
): Flat {
  check(flat.item.type === 'DEFAULT', 'Nesta tela edite somente itens padrão.');
  if (change?.options !== undefined) {
    const options = change.options;
    check(
      Array.isArray(options) && options.length > 0 && options.length <= 50,
      'Adicione de 1 a 50 complementos.',
    );
    const id = randomUUID(),
      name = label(change.name);
    check(
      !flat.optionGroups.some((g) => g.name.trim().toLowerCase() === name.toLowerCase()),
      'Grupo já cadastrado.',
    );
    const main = flat.products.find((p) => p.id === flat.item.productId)!;
    const ids = options.map((input) => {
      const added = product(input);
      const option = {
        id: randomUUID(),
        productId: added.id,
        status: status(input.status),
        price: { value: money(input.price, true) },
      };
      flat.products.push(added);
      flat.options.push(option);
      return option.id;
    });
    main.optionGroups = [...(main.optionGroups ?? []), { id, min: 0, max: ids.length }];
    flat.optionGroups.push({ id, name, status: 'AVAILABLE', optionGroupType: 'INGREDIENTS', optionIds: ids });
  } else {
    const target = key(change?.productId);
    const current = flat.products.find((p) => p.id === target);
    check(
      current && (target === flat.item.productId || flat.options.some((o) => o.productId === target)),
      'Produto não pertence ao item.',
    );
    current.name = label(change.name);
    if (change.description !== undefined) current.description = description(change.description);
    if (change.imagePath !== undefined) current.imagePath = image(change.imagePath);
  }
  return flat;
}
export function patch(kind: string, field: string, changes: Change[]) {
  check(Array.isArray(changes) && changes.length && changes.length <= 100, 'Selecione de 1 a 100 registros.');
  check(
    changes.every((c) => c && typeof c === 'object') &&
      new Set(changes.map((c) => key(c.id))).size === changes.length,
    'Seleção inválida ou repetida.',
  );
  const path = '/' + kind + '/' + field;
  switch (path) {
    case '/items/price': {
      // The individual endpoint addresses the item, while a price batch addresses products.
      if (changes.length === 1) {
        const [item] = changes;
        return { path, payload: { itemId: item.id, price: { value: money(item.price) } } };
      }
      const prices = changes.map((c) => ({ productId: key(c.productId), price: money(c.price) }));
      check(new Set(prices.map((p) => p.productId)).size === prices.length, 'Produto repetido.');
      return { path, payload: { prices } };
    }
    case '/items/status':
      if (changes.length === 1)
        return { path, payload: { itemId: changes[0].id, status: status(changes[0].status) } };
      return { path, payload: { items: changes.map((c) => ({ id: c.id, status: status(c.status) })) } };
    case '/options/price':
    case '/options/status': {
      check(changes.length === 1, 'Altere um complemento por vez.');
      const c = changes[0];
      return {
        path,
        payload: {
          optionId: c.id,
          ...(field === 'price' ? { price: { value: money(c.price, true) } } : { status: status(c.status) }),
        },
      };
    }
    default:
      check(false, 'Operação inválida.');
  }
}
export function encodedPhoto(file?: { buffer: Buffer; mimetype: string }) {
  const b = file?.buffer;
  check(b && b.length > 8 && b.length < 5_000_000, 'Selecione uma imagem JPG ou PNG de até 5 MB.');
  const png = b.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
  const jpeg = b.subarray(0, 3).toString('hex') === 'ffd8ff';
  check(
    (file.mimetype === 'image/png' && png) || (file.mimetype === 'image/jpeg' && jpeg),
    'Foto inválida. Use JPG ou PNG.',
  );
  return { image: 'data:' + file.mimetype + ';base64,' + b.toString('base64') };
}
