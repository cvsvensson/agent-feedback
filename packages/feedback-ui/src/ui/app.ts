import { el } from './dom.js';

export function createApp(): HTMLElement {
  return el(
    'div',
    { className: 'af-studio-shell' },
    el('header', { className: 'af-header' }, el('h1', {}, 'AgentFeedback Studio')),
    el('main', { className: 'af-main' }, el('p', {}, 'Native DOM Studio shell initialized successfully.'))
  );
}

export function mountApp(container: HTMLElement): void {
  container.appendChild(createApp());
}
