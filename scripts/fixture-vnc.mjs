import net from 'node:net';

const width = 320;
const height = 180;
const desktopName = Buffer.from('Fixture VNC Desktop', 'utf8');
const pixelFormat = Buffer.alloc(16);
pixelFormat.writeUInt32BE(32, 0);
pixelFormat[4] = 24;
pixelFormat[5] = 0;
pixelFormat[6] = 1;
pixelFormat.writeUInt16BE(255, 7);
pixelFormat.writeUInt16BE(255, 9);
pixelFormat.writeUInt16BE(255, 11);
pixelFormat[13] = 16;
pixelFormat[14] = 8;
pixelFormat[15] = 0;
const pixels = Buffer.alloc(width * height * 4);
for (let y = 0; y < height; y += 1) {
  for (let x = 0; x < width; x += 1) {
    const offset = (y * width + x) * 4;
    pixels[offset] = x & 255;
    pixels[offset + 1] = y & 255;
    pixels[offset + 2] = (x + y) & 255;
    pixels[offset + 3] = 0;
  }
}

function framebufferUpdate() {
  const header = Buffer.alloc(4);
  header[0] = 0;
  header.writeUInt16BE(1, 2);
  const rect = Buffer.alloc(12);
  rect.writeUInt16BE(0, 0);
  rect.writeUInt16BE(0, 2);
  rect.writeUInt16BE(width, 4);
  rect.writeUInt16BE(height, 6);
  rect.writeInt32BE(0, 8);
  return Buffer.concat([header, rect, pixels]);
}

export function startFixtureVnc() {
  const events = [];
  const server = net.createServer((socket) => {
    socket.setNoDelay(true);
    socket.write('RFB 003.008\n');
    let buffer = Buffer.alloc(0);
    let phase = 'version';
    let needed = 12;
    const parse = () => {
      while (true) {
        if (buffer.length < needed) return;
        const packet = buffer.subarray(0, needed);
        buffer = buffer.subarray(needed);
        if (phase === 'version') {
          events.push({ type: 'version', version: packet.toString('ascii') });
          socket.write(Buffer.from([1, 1]));
          phase = 'security';
          needed = 1;
        } else if (phase === 'security') {
          events.push({ type: 'security', selected: packet[0] });
          const result = Buffer.alloc(4);
          socket.write(result);
          phase = 'clientInit';
          needed = 1;
        } else if (phase === 'clientInit') {
          events.push({ type: 'client-init', shared: packet[0] });
          const init = Buffer.alloc(24 + desktopName.length);
          init.writeUInt16BE(width, 0);
          init.writeUInt16BE(height, 2);
          pixelFormat.copy(init, 4);
          init.writeUInt32BE(desktopName.length, 20);
          desktopName.copy(init, 24);
          socket.write(init);
          phase = 'messageType';
          needed = 1;
        } else if (phase === 'messageType') {
          const type = packet[0];
          if (type === 0) { phase = 'pixelFormat'; needed = 19; }
          else if (type === 2) { phase = 'encodingsHeader'; needed = 3; }
          else if (type === 3) { phase = 'framebufferRequest'; needed = 9; }
          else if (type === 4) { phase = 'keyEvent'; needed = 7; }
          else if (type === 5) { phase = 'pointerEvent'; needed = 5; }
          else if (type === 6) { phase = 'cutTextHeader'; needed = 7; }
          else { socket.destroy(); return; }
        } else if (phase === 'framebufferRequest') {
          if (events.length < 1000) events.push({ type: 'framebuffer-request', incremental: Boolean(packet[0]) });
          if (!packet[0]) socket.write(framebufferUpdate());
          phase = 'messageType';
          needed = 1;
        } else if (phase === 'keyEvent') {
          events.push({ type: 'key', down: Boolean(packet[0]), keysym: packet.readUInt32BE(3) });
          phase = 'messageType';
          needed = 1;
        } else if (phase === 'pointerEvent') {
          events.push({ type: 'pointer', x: packet.readUInt16BE(0), y: packet.readUInt16BE(2), mask: packet[4] });
          phase = 'messageType';
          needed = 1;
        } else if (phase === 'cutTextHeader') {
          needed = packet.readUInt32BE(3);
          phase = 'cutTextData';
        } else if (phase === 'cutTextData') {
          events.push({ type: 'clipboard', text: packet.toString('utf8') });
          phase = 'messageType';
          needed = 1;
        } else if (phase === 'encodingsHeader') {
          needed = packet.readUInt16BE(1) * 4;
          phase = 'encodings';
        } else {
          phase = 'messageType';
          needed = 1;
        }
      }
    };
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      parse();
    });
    socket.on('error', () => {});
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      events,
      port: server.address().port,
      close: () => new Promise((done) => server.close(done)),
    }));
  });
}
