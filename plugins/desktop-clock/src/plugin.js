'use strict';
const qtools = QtoolsPlugin.createQtools({ protocol: 'qtools.plugin/3' });
const slider = document.querySelector('input');
const button = document.querySelector('button');
const message = document.querySelector('output');
const report = error => { message.textContent = error.message; };
function tick() {
  const now = new Date();
  document.querySelector('time').textContent = now.toLocaleTimeString('zh-CN', { hour12: false });
  document.querySelector('#date').textContent = now.toLocaleDateString('zh-CN', { month:'long', day:'numeric', weekday:'short' });
}
function setOpacity(value) {
  qtools.window.setOpacity({ opacity: value / 100 }).then(() => {
    slider.value = String(value);
    message.textContent = '';
  }).catch(report);
}
tick();
setInterval(tick, 1000);
qtools.ready().then(async () => {
  const state = await qtools.window.getState();
  if (state.mode === 'embedded') {
    slider.hidden = true;
    button.textContent = '独立打开';
    button.onclick = () => qtools.window.detach().catch(report);
    return;
  }
  document.querySelector('main').onmousedown = event => {
    if (!event.button && !event.target.closest('button,input')) qtools.window.startDragging().catch(report);
  };
  slider.onchange = () => setOpacity(Number(slider.value));
  button.onclick = () => qtools.window.close().catch(report);
  qtools.tray.onEvent(event => { if (event.id === 'opaque') setOpacity(100); });
}).catch(report);
