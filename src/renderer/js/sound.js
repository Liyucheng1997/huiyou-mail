// 完成音效：勾掉一件事时“叮咚”一声。用 Web Audio 现场合成，不带音频文件。
let ctx = null;
let idle = 0;

// 像木琴敲一下：基音 + 一个很快消失的高泛音
function strike(freq, at, volume) {
  for (const [ratio, level, decay] of [[1, 1, 0.42], [4, 0.22, 0.09]]) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = freq * ratio;
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(volume * level, at + 0.004);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + decay);
    osc.connect(gain).connect(ctx.destination);
    osc.start(at);
    osc.stop(at + decay + 0.02);
  }
}

export async function playDone() {
  try {
    clearTimeout(idle);
    ctx = ctx || new AudioContext({ latencyHint: 'interactive' });
    await ctx.resume();
    const t = ctx.currentTime + 0.01;
    strike(783.99, t, 0.16); // G5
    strike(1174.66, t + 0.085, 0.18); // D6
    // 响完就让声卡歇着，不一直占着
    clearTimeout(idle);
    idle = setTimeout(() => ctx.suspend().catch(() => {}), 1500);
  } catch {
    // 没有声卡之类的：不响就是了，不影响勾掉
  }
}
