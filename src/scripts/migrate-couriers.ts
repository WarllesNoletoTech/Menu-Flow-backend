import { MongoClient } from 'mongodb';
import { assertSafeMongoUri } from '../common/mongo-uri-security';

// Deliberately no backfill of prices, ownership, access or work. A missing
// logisticsMode on existing stores preserves pre-module acceptance semantics.
async function main() {
  const client = new MongoClient(assertSafeMongoUri(process.env.MONGODB_URI));
  const apply = process.argv.includes('--apply');
  try {
    await client.connect();
    const db = client.db(),
      hello = await db.admin().command({ hello: 1 });
    if (!hello.setName && hello.msg !== 'isdbgrid')
      throw new Error('Configure um replica set ou cluster com transações.');
    const duplicates = await db
      .collection('courier_earnings')
      .aggregate([
        { $group: { _id: '$key', count: { $sum: 1 } } },
        { $match: { $or: [{ count: { $gt: 1 } }, { _id: null }] } },
        { $limit: 1 },
      ])
      .hasNext();
    if (duplicates) throw new Error('Revise as chaves de repasse antes de criar o índice único.');
    const legacy = await db.collection('restaurants').countDocuments({ logisticsMode: { $exists: false } });
    const active = await db
      .collection('orders')
      .countDocuments({
        fulfillment: 'DELIVERY',
        status: { $in: ['ACCEPTED', 'PREPARING', 'READY', 'OUT_FOR_DELIVERY'] },
      });
    if (apply) {
      await db.collection('orders').createIndex({ courierDue: 1 }, { sparse: true });
      await db.collection('orders').createIndex({ rappidexDetachAfter: 1 }, { sparse: true });
      await db.collection('ifoodorders').createIndex({ courierDue: 1 }, { sparse: true });
      await db.collection('courier_earnings').createIndex({ key: 1 }, { unique: true });
    }
    console.log(JSON.stringify({ apply, legacy, active }));
  } finally {
    await client.close();
  }
}
void main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
