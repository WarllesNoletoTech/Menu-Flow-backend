/** GHSA-qmhq-mh7j-xr7c: drivers below 7.8.0 must not perform SRV discovery. */
export function assertSafeMongoUri(uri: string | undefined): string {
  const value = uri?.trim();
  if (!value) throw new Error('MONGODB_URI must be configured.');
  if (!value.startsWith('mongodb://')) throw new Error('MONGODB_URI deve usar mongodb:// com hosts explícitos (GHSA-qmhq-mh7j-xr7c). Obtenha a URI padrão no provedor e preserve TLS, replicaSet e authSource.');
  return value;
}
