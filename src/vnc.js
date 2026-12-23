import RFB from '../node_modules/@novnc/novnc/core/rfb.js';

export function mountVnc(element, session, handlers) {
  element.classList.add('vnc-mount');
  element.dataset.testid = 'vnc-view';
  const rfb = new RFB(element, session.vnc.url, {
    credentials: session.vnc.credentials,
    shared: true,
  });
  rfb.scaleViewport = true;
  rfb.qualityLevel = 7;
  rfb.showDotCursor = true;
  const canvas = element.querySelector('canvas');
  if (canvas) {
    canvas.setAttribute('aria-label', `${session.host.name} 远程桌面`);
    canvas.setAttribute('tabindex', '0');
  }
  rfb.addEventListener('connect', () => handlers.connected());
  rfb.addEventListener('desktopname', (event) => handlers.desktopName?.(event.detail.name));
  rfb.addEventListener('credentialsrequired', async (event) => {
    try {
      const credentials = await handlers.credentials(event.detail.types);
      if (credentials) rfb.sendCredentials(credentials);
    } catch { /* 用户取消认证 */ }
  });
  rfb.addEventListener('clipboard', (event) => {
    navigator.clipboard?.writeText(event.detail.text || '').catch(() => {});
  });
  rfb.addEventListener('disconnect', (event) => handlers.disconnected(event.detail?.reason || '远程桌面已断开'));
  rfb.addEventListener('failure', (event) => handlers.failed?.(event.detail?.reason || 'VNC 连接失败'));
  return rfb;
}
