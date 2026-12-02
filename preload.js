const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ingriaDesktop', {
  isDesktop: true,
  platform: process.platform,
  notifyNewTicket: (payload = {}) => {
    ipcRenderer.send('ingria:new-ticket', {
      title: typeof payload.title === 'string' ? payload.title : 'Новая заявка',
      body: typeof payload.body === 'string' ? payload.body : 'Поступила новая заявка в журнале «Ингрия»',
      autoShow: payload.autoShow !== false
    });
  }
});

window.addEventListener('DOMContentLoaded', () => {
  document.documentElement.classList.add('is-desktop-app');
});
