// No WebRTC in Node: simple-peer then reports WEBRTC_SUPPORT = false, and the torrent
// client sticks to normal TCP/UDP peers, trackers and the DHT.
export const RTCPeerConnection = undefined;
export const RTCSessionDescription = undefined;
export const RTCIceCandidate = undefined;
export default {};
