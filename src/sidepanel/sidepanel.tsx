import { render } from 'preact';
import { App } from './App';
import { warmFromSession } from './cache';
import { setFirstGame } from './Home';
import { getShownGame } from '../core/shown-game';
import { AutoLogin } from './AutoLogin';

// What the last panel session knew, so the first frame is not blank.
// Opened by opnskin.com as a small window, only to turn automatic Steam reconnection on.
if (new URLSearchParams(location.search).get('autologin')) {
  render(<AutoLogin />, document.getElementById('root')!);
} else {
  Promise.all([warmFromSession(['state', 'wallet', 'inventory:730']), getShownGame('panel').then(setFirstGame)]).finally(() => render(<App />, document.getElementById('root')!));
}
