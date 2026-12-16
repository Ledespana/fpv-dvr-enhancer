/* ZIP sin comprimir: CRC-32 conocido y que `unzip -t` lo acepte con nombres UTF-8.
   deno run -A tests/zip.ts */
import { crc32, zipBlobs } from '../js/zip.js';

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' · ' + detail : ''}`);
  if (!ok) failures++;
}

check('CRC-32 de «123456789»', crc32(new TextEncoder().encode('123456789')) === 0xCBF43926);

const a = new Uint8Array(3_000_000).map((_, i) => (i * 7) & 255), b = new TextEncoder().encode('hola');
const zip = await zipBlobs([{ name: 'vuelo_mejorado-01.mp4', blob: new Blob([a]) }, { name: 'ñandú-02.mp4', blob: new Blob([b]) }]);
const dir = await Deno.makeTempDir();
await Deno.writeFile(dir + '/t.zip', new Uint8Array(await zip.arrayBuffer()));
const t = await new Deno.Command('unzip', { args: ['-t', dir + '/t.zip'], stdout: 'piped', stderr: 'piped' }).output();
const out = new TextDecoder().decode(t.stdout);
check('unzip -t sin errores', t.success && /No errors/.test(out), out.trim().split('\n').pop());
const l = new TextDecoder().decode((await new Deno.Command('python3', { args: ['-I', '-c', 'import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print(chr(10).join(z.namelist()))', dir + '/t.zip'], stdout: 'piped' }).output()).stdout);
check('nombres', l.trim().split('\n').join('|') === 'vuelo_mejorado-01.mp4|ñandú-02.mp4', l.trim());
await Deno.remove(dir, { recursive: true });
if (failures) Deno.exit(1);
