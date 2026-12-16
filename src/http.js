import { createServer } from 'node:http';

export const maxReplayBytes = 20 * 1024 * 1024;
const maxIniBytes = 64 * 1024;
const maxBodyBytes = maxReplayBytes + maxIniBytes + 8192;

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function reply(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

function integer(value, max) {
  if (!/^\d{1,10}$/.test(String(value))) return null;
  const number = Number(value);
  return number > 0 && number <= max ? number : null;
}

function driverName(value) {
  if (typeof value !== 'string' || value.length > 256) return null;
  const normalized = value.normalize('NFC').replace(/\p{C}/gu, '').trim();
  return Array.from(normalized).slice(0, 64).join('') || 'RBR Driver';
}

async function body(req, max) {
  if (Number(req.headers['content-length']) > max) throw new RequestError(413, 'too_large');
  return new Promise((resolve, reject) => {
    const chunks = [];
    let length = 0;
    req.on('data', (chunk) => {
      length += chunk.length;
      if (length > max) {
        reject(new RequestError(413, 'too_large'));
      } else {
        chunks.push(chunk);
      }
    });
    req.once('end', () => {
      if (length <= max) resolve(Buffer.concat(chunks, length));
    });
    req.once('error', reject);
  });
}

export function createApi(store) {
  return createServer({ requestTimeout: 30000 }, async (req, res) => {
    try {
      const preflight = req.url === '/api/hotlap/check';
      if (req.method !== 'POST' || (!preflight && req.url !== '/api/hotlap')) {
        return reply(res, 404, { error: 'not_found' });
      }
      const driver = req.headers['x-rbr-driver-id'];
      if (typeof driver !== 'string' || !/^[a-f0-9]{32}$/.test(driver)) {
        return reply(res, 400, { error: 'invalid_driver_id' });
      }
      const user = `rbr:${driver}`;
      const car = integer(req.headers['x-rsf-car-id'], 2147483647);
      const track = integer(req.headers['x-rsf-track-id'], 2147483647);
      if (!car || !track || !store.routeExists(car, track)) {
        return reply(res, 422, { error: 'unknown_car_or_track' });
      }

      if (preflight) {
        const time = integer(req.headers['x-rsf-time-ms'], 86400000);
        if (!time) return reply(res, 400, { error: 'invalid_time_ms' });
        const best = store.best(user, car, track);
        return best === undefined || time < best
          ? reply(res, 200, { upload: true })
          : reply(res, 409, { upload: false, time_ms: best });
      }

      const contentType = req.headers['content-type'] ?? '';
      if (!/^multipart\/form-data\s*;/i.test(contentType)) {
        return reply(res, 415, { error: 'expected_multipart' });
      }
      const bytes = await body(req, maxBodyBytes);
      const form = await new Response(bytes, { headers: { 'content-type': contentType } })
        .formData().catch(() => { throw new RequestError(400, 'invalid_multipart'); });
      const time = integer(form.get('time_ms'), 86400000);
      const name = driverName(form.get('driver_name'));
      const replay = form.get('replay');
      const ini = form.get('replay_ini');
      if (!time || !name || form.getAll('driver_name').length !== 1
        || form.getAll('time_ms').length !== 1 || form.getAll('replay').length !== 1
        || !(replay instanceof File) || !/\.rpl$/i.test(replay.name)
        || replay.size < 36 || replay.size > maxReplayBytes
        || form.getAll('replay_ini').length > 1
        || (ini !== null && (!(ini instanceof File) || !/\.ini$/i.test(ini.name)
          || ini.size === 0 || ini.size > maxIniBytes))) {
        return reply(res, 400, { error: 'invalid_result_or_replay' });
      }
      const data = new Uint8Array(await replay.arrayBuffer());
      const metadata = ini ? new Uint8Array(await ini.arrayBuffer()) : null;
      const saved = store.save(user, name, car, track, time, data, metadata);
      if (!saved) {
        return reply(res, 409, { upload: false, time_ms: store.best(user, car, track) });
      }
      return reply(res, 201, saved);
    } catch (error) {
      if (error instanceof RequestError) return reply(res, error.status, { error: error.message });
      console.error('HTTP:', error.message);
      return reply(res, 500, { error: 'internal_error' });
    }
  });
}
