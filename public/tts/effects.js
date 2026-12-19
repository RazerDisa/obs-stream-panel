'use strict';
// Звуковые эффекты для голосов. Каждый строит цепочку узлов Web Audio:
// input -> ... -> output. tail — сколько секунд эффект «звенит» после конца речи.
window.TTSEffects = (() => {
  function distortionCurve(amount) {
    const n = 1024, curve = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = (i * 2) / n - 1;
      curve[i] = ((3 + amount) * x * 20 * Math.PI / 180) / (Math.PI + amount * Math.abs(x));
    }
    return curve;
  }

  function impulse(ctx, seconds, decay) {
    const len = Math.floor(ctx.sampleRate * seconds);
    const buf = ctx.createBuffer(2, len, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
    }
    return buf;
  }

  const filter = (ctx, type, freq, q = 0.7) => { const f = ctx.createBiquadFilter(); f.type = type; f.frequency.value = freq; f.Q.value = q; return f; };
  const gain = (ctx, v) => { const g = ctx.createGain(); g.gain.value = v; return g; };
  const chain = (...nodes) => { for (let i = 0; i < nodes.length - 1; i++) nodes[i].connect(nodes[i + 1]); return nodes; };

  const builders = {
    echo(ctx) {
      const input = gain(ctx, 1), output = gain(ctx, 1);
      const delay = ctx.createDelay(1); delay.delayTime.value = 0.28;
      const fb = gain(ctx, 0.38), wet = gain(ctx, 0.55);
      input.connect(output);
      chain(input, delay, wet, output);
      chain(delay, fb, delay);
      return { input, output, tail: 1.6 };
    },
    cave(ctx) {
      const input = gain(ctx, 1), output = gain(ctx, 1);
      const conv = ctx.createConvolver(); conv.buffer = impulse(ctx, 3, 2.5);
      input.connect(gain(ctx, 0.6)).connect(output);
      chain(input, conv, gain(ctx, 0.9), output);
      return { input, output, tail: 2.5 };
    },
    radio(ctx) {
      const ws = ctx.createWaveShaper(); ws.curve = distortionCurve(60); ws.oversample = '4x';
      const [input, , , , output] = chain(filter(ctx, 'highpass', 600), filter(ctx, 'lowpass', 2800), ws, filter(ctx, 'peaking', 1500, 1), gain(ctx, 0.8));
      return { input, output, tail: 0 };
    },
    phone(ctx) {
      const ws = ctx.createWaveShaper(); ws.curve = distortionCurve(15);
      const [input, , , output] = chain(filter(ctx, 'highpass', 400, 1.2), filter(ctx, 'lowpass', 3200, 1.2), ws, gain(ctx, 1));
      return { input, output, tail: 0 };
    },
    robot(ctx) {
      // кольцевая модуляция: сигнал умножается на синус 55 Гц
      const input = gain(ctx, 1), ring = gain(ctx, 0), output = gain(ctx, 1.6);
      const osc = ctx.createOscillator(); osc.frequency.value = 55; osc.start();
      osc.connect(ring.gain);
      chain(input, ring, output);
      return { input, output, tail: 0, stop: () => osc.stop() };
    },
    underwater(ctx) {
      const lp = filter(ctx, 'lowpass', 550, 4);
      const lfo = ctx.createOscillator(); lfo.frequency.value = 3;
      const depth = gain(ctx, 200); lfo.connect(depth).connect(lp.frequency); lfo.start();
      const input = gain(ctx, 1), output = gain(ctx, 1.4);
      chain(input, lp, output);
      return { input, output, tail: 0, stop: () => lfo.stop() };
    },
    megaphone(ctx) {
      const ws = ctx.createWaveShaper(); ws.curve = distortionCurve(25);
      const input = gain(ctx, 1), output = gain(ctx, 1);
      const delay = ctx.createDelay(1); delay.delayTime.value = 0.12;
      chain(input, filter(ctx, 'highpass', 900), filter(ctx, 'lowpass', 4000), ws, output);
      chain(ws, delay, gain(ctx, 0.3), output);
      return { input, output, tail: 0.3 };
    },
  };

  /** Подключить <audio> к эффекту. Возвращает { setVolume, stop, tail } или null (эффект не нужен). */
  function attach(ctx, audioEl, name, volume) {
    const build = builders[name];
    if (!build) return null;
    const src = ctx.createMediaElementSource(audioEl);
    const fx = build(ctx);
    const vol = gain(ctx, volume);
    src.connect(fx.input);
    fx.output.connect(vol).connect(ctx.destination);
    return {
      tail: fx.tail,
      setVolume: (v) => vol.gain.setTargetAtTime(v, ctx.currentTime, 0.05),
      stop: () => { try { fx.stop && fx.stop(); vol.disconnect(); } catch (_) {} },
    };
  }

  return { attach, names: Object.keys(builders) };
})();
