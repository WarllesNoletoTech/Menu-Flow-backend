/** GHSA-qmhq-mh7j-xr7c: drivers below 7.8.0 must not perform SRV discovery. */
export function assertSafeMongoUri(uri: string | undefined): string {
  const value = uri?.trim();
  if (!value) throw new Error('MONGODB_URI must be configured.');
  if (!value.startsWith('mongodb://')) throw new Error('MONGODB_URI deve usar mongodb:// com hosts explícitos (GHSA-qmhq-mh7j-xr7c). Obtenha a URI padrão no provedor e preserve TLS, replicaSet e authSource.');
  // This service never uses OIDC. Reject it before the driver can select a callback.
  const query = value.slice(value.indexOf('?') + 1);
  if (value.includes('?')) {
    for (const field of query.split('&')) {
      const [name, mechanism] = field.split('=');
      if (decodeURIComponent(name).toLowerCase() === 'authmechanism' &&
          decodeURIComponent(mechanism || '').trim().toUpperCase() === 'MONGODB-OIDC') {
        throw new Error('Mecanismo OIDC indisponível para esta conexão MongoDB.');
      }
    }
  }
  return value;
}
