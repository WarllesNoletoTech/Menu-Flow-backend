// A separate global counter preserves the existing unique orderNumber index and tracking URLs.
export async function nextOrderNumber(counter: { findOneAndUpdate: (filter: { _id: string }, update: { $inc: { sequence: number } }, options: { upsert: true; returnDocument: 'after'; includeResultMetadata: false }) => Promise<{ sequence: number } | null> }): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const row = await counter.findOneAndUpdate({ _id: 'orders' }, { $inc: { sequence: 1 } }, { upsert: true, returnDocument: 'after', includeResultMetadata: false });
      if (!row || !Number.isSafeInteger(row.sequence) || row.sequence < 1) throw new Error('Contador de pedidos inválido.');
      return `Menu-${String(row.sequence).padStart(4, '0')}`;
    } catch (error) {
      if ((error as { code?: number }).code !== 11000 || attempt === 4) throw error;
    }
  }
  throw new Error('Não foi possível reservar número de pedido.');
}
