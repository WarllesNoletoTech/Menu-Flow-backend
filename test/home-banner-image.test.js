const test=require('node:test'),assert=require('node:assert/strict');
const {encodeBannerImage,decodeBannerImage,bannerImageReference,MAX_BANNER_IMAGE_BYTES}=require('../dist/home-banners/home-banner-image');
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aT2QAAAAASUVORK5CYII=','base64');
test('upload PNG persiste os bytes e gera rota versionada',()=>{const stored=encodeBannerImage({buffer:png,mimetype:'image/png'});assert.ok(stored);assert.deepEqual(decodeBannerImage(stored).bytes,png);assert.equal(bannerImageReference('123','desktop',stored,new Date(1000)),'/public/home-banners/123/image/desktop?v=1000');});
test('rejeita SVG, MIME falso e imagens acima de 3MB',()=>{assert.equal(encodeBannerImage({buffer:Buffer.from('<svg onload="alert(1)"/>'),mimetype:'image/svg+xml'}),null);assert.equal(encodeBannerImage({buffer:png,mimetype:'image/jpeg'}),null);assert.equal(encodeBannerImage({buffer:Buffer.alloc(MAX_BANNER_IMAGE_BYTES+1),mimetype:'image/png'}),null);});
test('preserva links legados sem converter o endereço',()=>assert.equal(bannerImageReference('123','mobile','https://example.com/a.png'),'https://example.com/a.png'));
