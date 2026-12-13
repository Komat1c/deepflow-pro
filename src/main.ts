import './platform'; // must stay first: installs the Android bridge before the app reads it
import { App } from './app/App';
import { bindChart } from './chart/interaction';
import { renderCVD, renderMain } from './chart/render';
import { bindUi, chartMenu, createUi } from './ui/bind';
import { bindMobile } from './ui/mobile';
import { bindBotPanel } from './ui/botPanel';

const app = new App();
const ui = createUi(app);
app.ui = ui;

const main = document.getElementById('mainCanvas') as HTMLCanvasElement;
const cvd = document.getElementById('cvdCanvas') as HTMLCanvasElement;
const hud = {
  sym: document.getElementById('hudSym')!,
  session: document.getElementById('hudSession')!,
  ohlc: document.getElementById('hudOhlc')!,
  delta: document.getElementById('hudDelta')!,
  ar: document.getElementById('hudAr')!,
  derivs: document.getElementById('hudDerivs')!
};

app.renderChart = () => {
  renderMain(app, main, hud);
  if (app.ws.ind.showCVD) renderCVD(app, cvd);
};

const menu = chartMenu(app);
bindChart(app, main, menu.open, menu.close);
bindUi(app);
bindMobile(app);
bindBotPanel(app);
ui.renderAll();
app.init(ui).then(() => ui.renderAll());

// expose for debugging in DevTools
(window as any).deepflowApp = app;
