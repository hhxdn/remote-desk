// ICE 配置集中构造：主控与被控必须用同一套策略，否则一侧只收中继、一侧只发直连，永远连不上

// 判断是否强制走中继：
// 1) URL 带 ?relay=1（临时排障，刷新即失效）
// 2) localStorage 的 rd:force_relay=1（长期固定在某个浏览器里做中继验证）
export function isForceRelay(): boolean {
  try {
    if (new URLSearchParams(location.search).get('relay') === '1') return true;
    return localStorage.getItem('rd:force_relay') === '1';
  } catch {
    // 隐私模式等场景下访问 localStorage 会抛异常，按未开启处理
    return false;
  }
}

// 构造 RTCPeerConnection 配置
// force=true 时 iceTransportPolicy 收窄为 relay：不收集 host/srflx 候选，
// 只保留 TURN 分配的中继候选，用来验证 TURN 凭证与中继链路是否真的可用
export function rtcConfig(iceServers: RTCIceServer[], force?: boolean): RTCConfiguration {
  const relay = force ?? isForceRelay();
  return { iceServers, iceTransportPolicy: relay ? 'relay' : 'all' };
}