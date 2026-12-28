const BANNER_ID = 'opnskin-banner';

const COLORS = {
  info: { bg: '#1a1a2e', border: '#e94560', text: '#fff' },
  success: { bg: '#0f3d0f', border: '#4caf50', text: '#fff' },
  error: { bg: '#3d0f0f', border: '#f44336', text: '#fff' },
};

export function showBanner(text: string, type: 'info' | 'success' | 'error') {
  let banner = document.getElementById(BANNER_ID);

  if (!banner) {
    banner = document.createElement('div');
    banner.id = BANNER_ID;
    Object.assign(banner.style, {
      position: 'fixed',
      top: '10px',
      right: '10px',
      zIndex: '999999',
      padding: '12px 20px',
      borderRadius: '8px',
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
      fontSize: '13px',
      maxWidth: '400px',
      boxShadow: '0 4px 12px rgba(0,0,0,0.4)',
      transition: 'opacity 0.3s ease',
      cursor: 'pointer',
    });
    banner.addEventListener('click', () => {
      banner!.style.opacity = '0';
      setTimeout(() => banner!.remove(), 300);
    });
    document.body.appendChild(banner);
  }

  const colors = COLORS[type];
  Object.assign(banner.style, {
    background: colors.bg,
    borderLeft: `4px solid ${colors.border}`,
    color: colors.text,
    opacity: '1',
  });
  banner.textContent = text;

  // Auto-dismiss after 8s for success, 15s for errors
  const dismissMs = type === 'error' ? 15000 : 8000;
  setTimeout(() => {
    if (banner && banner.parentNode) {
      banner.style.opacity = '0';
      setTimeout(() => banner!.remove(), 300);
    }
  }, dismissMs);
}
