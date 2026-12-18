import { createReadStream } from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream';
import { createGunzip } from 'node:zlib';

const blockSize = 512;
const endBlock = Buffer.alloc(blockSize);
const maxTarBytes = 512 * 1024 * 1024;
const maxEntries = 10_000;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function octal(field) {
  const match = /^[\0 ]*([0-7]+)[\0 ]*$/.exec(field.toString('latin1'));
  if (!match) throw new Error('Invalid tar numeric field');
  return Number.parseInt(match[1], 8);
}

function textField(field) {
  const end = field.indexOf(0);
  if (end < 0) return decoder.decode(field);
  if (field.subarray(end).some((byte) => byte !== 0)) {
    throw new Error('Invalid tar path field');
  }
  return decoder.decode(field.subarray(0, end));
}

function parseHeader(header) {
  let checksum = 0;
  for (let i = 0; i < blockSize; i += 1) {
    checksum += i >= 148 && i < 156 ? 32 : header[i];
  }
  if (checksum !== octal(header.subarray(148, 156))) throw new Error('Invalid tar header checksum');

  const format = header.toString('latin1', 257, 265);
  const ustar = format === 'ustar\0' + '00';
  if (!ustar && format !== 'ustar  \0') throw new Error('Unsupported tar header format');

  const type = header[156];
  if (type === 49 || type === 50) throw new Error('Tar links are not allowed');
  const directory = type === 53;
  if (!directory && type !== 0 && type !== 48) {
    throw new Error('Tar entry type is not a regular file or directory');
  }
  if (header.subarray(157, 257).some((byte) => byte !== 0)) {
    throw new Error('Tar link targets are not allowed');
  }

  const name = textField(header.subarray(0, 100));
  const prefix = ustar ? textField(header.subarray(345, 500)) : '';
  const size = octal(header.subarray(124, 136));
  if (!name || (directory && size !== 0)) throw new Error('Invalid tar member');
  return { name: prefix ? prefix + '/' + name : name, size, directory };
}

function pathParts(name, directory) {
  if (name.startsWith('/') || /[<>:"\\|?*\x00-\x1f\x7f]/.test(name)) {
    throw new Error('Unsafe tar path: ' + JSON.stringify(name));
  }

  const parts = name.split('/').filter((part) => part !== '' && part !== '.');
  const reserved = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?: *\.|$)/i;
  if ((!directory && (parts.length === 0 || name.endsWith('/'))) ||
      parts.some((part) => part === '..' || /[ .]$/.test(part) || reserved.test(part))) {
    throw new Error('Unsafe tar path: ' + JSON.stringify(name));
  }
  return parts;
}

async function* take(read, size) {
  while (size > 0) {
    const chunk = await read(size);
    if (!chunk) throw new Error('Truncated tar archive');
    size -= chunk.length;
    yield chunk;
  }
}

async function readHeader(read) {
  const pieces = [];
  for await (const piece of take(read, blockSize)) pieces.push(piece);
  return Buffer.concat(pieces, blockSize);
}

export async function extractArchive(file, destination) {
  if (!(await stat(file)).isFile()) throw new Error('Companion archive must be a regular file');
  await mkdir(destination, { mode: 0o700 });
  const stream = pipeline(createReadStream(file), createGunzip(), () => {});
  const chunks = stream[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);
  let decodedBytes = 0;
  const read = async (limit) => {
    if (pending.length === 0) {
      const next = await chunks.next();
      if (next.done) return undefined;
      pending = next.value;
      decodedBytes += pending.length;
      if (decodedBytes > maxTarBytes) throw new Error('Tar exceeds the 512 MiB expanded size limit');
    }
    const piece = pending.subarray(0, limit);
    pending = pending.subarray(piece.length);
    return piece;
  };

  let files = 0;
  let directories = 0;
  let bytes = 0;
  try {
    for (let index = 0; ; index += 1) {
      const header = await readHeader(read);
      if (header.equals(endBlock)) break;
      if (index === maxEntries) throw new Error('Tar exceeds the 10,000 entry limit');
      const { name, size, directory } = parseHeader(header);
      const parts = pathParts(name, directory);
      const target = join(destination, ...parts);
      if (directory) {
        if (parts.length > 0) {
          await mkdir(target, { recursive: true, mode: 0o700 });
          directories += 1;
        }
      } else {
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await writeFile(target, take(read, size), { flag: 'wx', mode: 0o600 });
        files += 1;
        bytes += size;
      }
      const padding = (blockSize - (size % blockSize)) % blockSize;
      for await (const _ of take(read, padding)) { /* Skip member padding. */ }
    }

    if (!(await readHeader(read)).equals(endBlock)) throw new Error('Invalid tar end marker');
    for (let rest = await read(64 * 1024); rest; rest = await read(64 * 1024)) {
      if (rest.some((byte) => byte !== 0)) throw new Error('Unexpected data after tar end marker');
    }
    return { files, directories, bytes };
  } finally {
    await chunks.return();
  }
}
