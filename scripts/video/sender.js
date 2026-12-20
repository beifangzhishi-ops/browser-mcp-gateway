(() => {
  const port = chrome.runtime.connect({ name: 'bmg-video' });
  const startup = setTimeout(() => window.close(), 10000);
  let current;
  function stop(link) {
    if (!link) return;
    if (current === link) current = null;
    clearTimeout(link.timer);
    link.pc.close();
    link.stream?.getTracks().forEach(track => track.stop());
    window.close();
  }
  function renew(link) {
    clearTimeout(link.timer);
    link.timer = setTimeout(() => stop(link), 15000);
  }
  async function signal({ op, channel, streamId, offer, width, height }) {
    if (op !== 'start') {
      if (!current || current.channel !== channel) return { success: false };
      if (op !== 'keep') return { success: false };
      renew(current);
      return { success: true };
    }
    clearTimeout(startup);
    const pc = new RTCPeerConnection({ iceServers: [] });
    const link = current = { pc, channel };
    renew(link);
    try {
      link.stream = await navigator.mediaDevices.getUserMedia({
        audio: false, video: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId, maxFrameRate: 30, maxWidth: width, maxHeight: height } },
      });
      if (link !== current) throw Error();
      const track = link.stream.getVideoTracks()[0];
      track.onended = () => stop(link);
      pc.onconnectionstatechange = () => {
        if (['failed', 'disconnected'].includes(pc.connectionState)) stop(link);
      };
      await pc.setRemoteDescription({ type: 'offer', sdp: offer });
      pc.addTrack(track, link.stream);
      await pc.setLocalDescription(await pc.createAnswer());
      if (pc.iceGatheringState !== 'complete') await new Promise(resolve => {
        const timer = setTimeout(resolve, 2000);
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === 'complete') { clearTimeout(timer); resolve(); }
        };
      });
      if (current !== link) throw Error();
      return { success: true, answer: pc.localDescription.sdp };
    } catch {
      stop(link);
      return { success: false };
    }
  }
  port.onMessage.addListener(message => {
    signal(message).then(reply => port.postMessage(reply)).catch(() => stop(current));
  });
  port.onDisconnect.addListener(() => {
    if (current) stop(current);
    else window.close();
  });
})();
