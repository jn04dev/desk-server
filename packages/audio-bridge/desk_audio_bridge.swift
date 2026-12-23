import AVFoundation
import AudioToolbox
import CoreAudio
import Darwin
import Foundation

// MARK: - CoreAudio Device Discovery

struct AudioDeviceInfo: Codable {
    let id: UInt32
    let name: String
    let uid: String
    let inputChannels: Int
    let outputChannels: Int
    let sampleRate: Double
}

func getDeviceStringProperty(_ deviceID: AudioDeviceID, selector: AudioObjectPropertySelector) -> String {
    var address = AudioObjectPropertyAddress(
        mSelector: selector,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var cfStr: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    let status = AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, &cfStr)
    guard status == noErr, let str = cfStr?.takeUnretainedValue() else { return "" }
    return str as String
}

func getChannelCount(_ deviceID: AudioDeviceID, scope: AudioObjectPropertyScope) -> Int {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyStreamConfiguration,
        mScope: scope,
        mElement: kAudioObjectPropertyElementMain
    )
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(deviceID, &address, 0, nil, &size) == noErr, size > 0 else {
        return 0
    }
    let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
    defer { raw.deallocate() }
    let listPtr = raw.bindMemory(to: AudioBufferList.self, capacity: 1)
    guard AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, listPtr) == noErr else {
        return 0
    }
    let buffers = UnsafeMutableAudioBufferListPointer(listPtr)
    return buffers.reduce(0) { $0 + Int($1.mNumberChannels) }
}

func getNominalSampleRate(_ deviceID: AudioDeviceID) -> Double {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyNominalSampleRate,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var rate: Float64 = 0
    var size = UInt32(MemoryLayout<Float64>.size)
    guard AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, &rate) == noErr else {
        return 0
    }
    return rate
}

func listDevices() -> [AudioDeviceInfo] {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDevices,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size) == noErr else {
        return []
    }
    let count = Int(size) / MemoryLayout<AudioDeviceID>.size
    var ids = [AudioDeviceID](repeating: 0, count: count)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &ids) == noErr else {
        return []
    }
    return ids.map { id in
        AudioDeviceInfo(
            id: id,
            name: getDeviceStringProperty(id, selector: kAudioDevicePropertyDeviceNameCFString),
            uid: getDeviceStringProperty(id, selector: kAudioDevicePropertyDeviceUID),
            inputChannels: getChannelCount(id, scope: kAudioObjectPropertyScopeInput),
            outputChannels: getChannelCount(id, scope: kAudioObjectPropertyScopeOutput),
            sampleRate: getNominalSampleRate(id)
        )
    }
}

func findDevice(named query: String, requireInput: Bool = false, requireOutput: Bool = false) -> AudioDeviceInfo? {
    let devices = listDevices()
    if let exact = devices.first(where: {
        $0.name == query
            && (!requireInput || $0.inputChannels > 0)
            && (!requireOutput || $0.outputChannels > 0)
    }) {
        return exact
    }
    let lower = query.lowercased()
    return devices.first(where: {
        $0.name.lowercased().contains(lower)
            && (!requireInput || $0.inputChannels > 0)
            && (!requireOutput || $0.outputChannels > 0)
    })
}

func setUnitDevice(_ unit: AudioUnit, deviceID: AudioDeviceID) throws {
    var dev = deviceID
    let status = AudioUnitSetProperty(
        unit,
        kAudioOutputUnitProperty_CurrentDevice,
        kAudioUnitScope_Global,
        0,
        &dev,
        UInt32(MemoryLayout<AudioDeviceID>.size)
    )
    guard status == noErr else {
        throw NSError(
            domain: "DeskAudioBridge",
            code: Int(status),
            userInfo: [NSLocalizedDescriptionKey: "Failed to bind AudioUnit to device \(deviceID) (OSStatus \(status))"]
        )
    }
}

// MARK: - Low-Latency Float32 Ring Buffer (os_unfair_lock protected)

final class FloatRingBuffer: @unchecked Sendable {
    private var storage: [Float]
    private let capacity: Int
    private let maxQueued: Int
    private let quietBlock: Int
    private var readIndex: Int = 0
    private var writeIndex: Int = 0
    private var count: Int = 0
    private var lock = os_unfair_lock()
    private var lastSample: Float = 0

    init(capacity: Int, maxQueued: Int, quietBlock: Int) {
        self.capacity = max(1024, capacity)
        self.maxQueued = min(self.capacity, max(512, maxQueued))
        self.quietBlock = min(self.maxQueued, max(1, quietBlock))
        self.storage = [Float](repeating: 0, count: self.capacity)
    }

    func push(_ samples: [Float]) {
        guard !samples.isEmpty else { return }
        os_unfair_lock_lock(&lock)
        defer { os_unfair_lock_unlock(&lock) }

        let toWrite = min(samples.count, capacity)
        let startOffset = samples.count - toWrite
        if toWrite > capacity - count {
            let drop = toWrite - (capacity - count)
            readIndex = (readIndex + drop) % capacity
            count -= drop
        }
        for i in startOffset..<samples.count {
            storage[writeIndex] = samples[i]
            writeIndex = (writeIndex + 1) % capacity
            count += 1
        }
    }

    func pop(into dst: UnsafeMutablePointer<Float>, frameCount: Int) {
        os_unfair_lock_lock(&lock)
        defer { os_unfair_lock_unlock(&lock) }

        // A network stall delivers its speech in one burst. Catch up by skipping silence, never speech.
        while count > maxQueued, nextBlockIsQuiet() {
            readIndex = (readIndex + quietBlock) % capacity
            count -= quietBlock
        }

        let avail = min(count, frameCount)
        var last = lastSample
        for i in 0..<avail {
            let s = storage[readIndex]
            readIndex = (readIndex + 1) % capacity
            dst[i] = s
            last = s
        }
        count -= avail
        // Smooth decay to zero on underrun to prevent audible clicks
        if avail < frameCount {
            for i in avail..<frameCount {
                last *= 0.90
                if abs(last) < 1e-5 { last = 0 }
                dst[i] = last
            }
        }
        lastSample = last
    }

    /// Below RMS 0.0025, the level under which the app itself stops sending the mic as silence.
    private func nextBlockIsQuiet() -> Bool {
        var energy: Float = 0
        for i in 0..<quietBlock {
            let s = storage[(readIndex + i) % capacity]
            energy += s * s
        }
        return energy < 0.0025 * 0.0025 * Float(quietBlock)
    }
}

// MARK: - Continuous Phase-Preserving Linear Resampler

final class StreamResampler {
    private let srcRate: Double
    private let dstRate: Double
    private let step: Double
    private var prevSample: Float = 0
    private var hasPrev: Bool = false
    private var fracPos: Double = 0

    init(from srcRate: Double, to dstRate: Double) {
        self.srcRate = max(1.0, srcRate)
        self.dstRate = max(1.0, dstRate)
        self.step = self.srcRate / self.dstRate
    }

    func process(_ input: [Float]) -> [Float] {
        guard !input.isEmpty else { return [] }
        if abs(srcRate - dstRate) < 1.0 {
            prevSample = input[input.count - 1]
            hasPrev = true
            return input
        }
        // Fast exact 2:1 downsample with 2-tap box average (e.g. 48kHz -> 24kHz)
        if abs(step - 2.0) < 1e-6 && fracPos == 0 && (input.count % 2 == 0) {
            let outLen = input.count / 2
            var out = [Float](repeating: 0, count: outLen)
            for i in 0..<outLen {
                out[i] = 0.5 * (input[i * 2] + input[i * 2 + 1])
            }
            prevSample = input[input.count - 1]
            hasPrev = true
            return out
        }

        let estimated = Int(ceil(Double(input.count) / step)) + 2
        var out: [Float] = []
        out.reserveCapacity(max(1, estimated))

        var pos = fracPos
        let n = Double(input.count)
        while pos < n {
            let i0 = Int(floor(pos))
            let frac = Float(pos - Double(i0))
            let s0: Float
            if i0 < 0 {
                s0 = hasPrev ? prevSample : input[0]
            } else {
                s0 = input[min(i0, input.count - 1)]
            }
            let i1 = i0 + 1
            let s1: Float = i1 < input.count ? input[max(0, i1)] : input[input.count - 1]
            out.append(s0 + (s1 - s0) * frac)
            pos += step
        }
        fracPos = pos - n
        prevSample = input[input.count - 1]
        hasPrev = true
        return out
    }
}

// MARK: - Non-Blocking Stdout Writer Queue

final class StdoutQueue: @unchecked Sendable {
    private var queue: [Data] = []
    private let maxChunks: Int
    private var lock = os_unfair_lock()
    private let sem = DispatchSemaphore(value: 0)
    private var closed = false
    private let onBrokenPipe: () -> Void

    init(maxChunks: Int = 64, onBrokenPipe: @escaping () -> Void) {
        self.maxChunks = maxChunks
        self.onBrokenPipe = onBrokenPipe
    }

    func enqueue(_ data: Data) {
        guard !data.isEmpty else { return }
        os_unfair_lock_lock(&lock)
        if closed {
            os_unfair_lock_unlock(&lock)
            return
        }
        if queue.count >= maxChunks {
            queue.removeFirst()
        }
        queue.append(data)
        os_unfair_lock_unlock(&lock)
        sem.signal()
    }

    func close() {
        os_unfair_lock_lock(&lock)
        closed = true
        os_unfair_lock_unlock(&lock)
        sem.signal()
    }

    func startWriterThread() {
        let thread = Thread { [weak self] in
            self?.runLoop()
        }
        thread.name = "desk-audio-stdout"
        thread.start()
    }

    private func runLoop() {
        while true {
            sem.wait()
            os_unfair_lock_lock(&lock)
            let item = queue.isEmpty ? nil : queue.removeFirst()
            let isClosed = closed && queue.isEmpty
            os_unfair_lock_unlock(&lock)

            if let data = item {
                let ok = writeAll(fd: STDOUT_FILENO, data: data)
                if !ok {
                    onBrokenPipe()
                    return
                }
            }
            if isClosed { return }
        }
    }
}

func writeAll(fd: Int32, data: Data) -> Bool {
    return data.withUnsafeBytes { rawBuf in
        guard let base = rawBuf.baseAddress else { return true }
        var offset = 0
        let total = rawBuf.count
        while offset < total {
            let n = Darwin.write(fd, base.advanced(by: offset), total - offset)
            if n > 0 {
                offset += n
            } else if n < 0 && errno == EINTR {
                continue
            } else {
                return false
            }
        }
        return true
    }
}

private var stderrLock = os_unfair_lock()

func emitStderrJson(_ obj: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]),
       let line = String(data: data, encoding: .utf8) {
        os_unfair_lock_lock(&stderrLock)
        fputs(line + "\n", stderr)
        fflush(stderr)
        os_unfair_lock_unlock(&stderrLock)
    }
}

// MARK: - Full-Duplex CoreAudio Bridge

func runDuplex(
    inName: String,
    outName: String,
    clientInRate: Int,
    clientOutRate: Int,
    silenceThreshold: Float,
    hangoverMs: Int
) throws {
    signal(SIGPIPE, SIG_IGN)

    guard let inDev = findDevice(named: inName, requireInput: true) else {
        throw NSError(domain: "DeskAudioBridge", code: 1, userInfo: [NSLocalizedDescriptionKey: "Input device not found: \(inName)"])
    }
    guard let outDev = findDevice(named: outName, requireOutput: true) else {
        throw NSError(domain: "DeskAudioBridge", code: 2, userInfo: [NSLocalizedDescriptionKey: "Output device not found: \(outName)"])
    }

    // 0) Enforce unity gain + unmute on BlackHole loopback devices and guard against live macOS volume/mute changes
    ensureLoopbackUnityGain(device: inDev, phase: "startup")
    if outDev.id != inDev.id {
        ensureLoopbackUnityGain(device: outDev, phase: "startup")
    }
    let gainGuard = LoopbackGainGuard(devices: [inDev, outDev])
    gainGuard.start()
    defer {
        gainGuard.stop()
    }

    let stopSem = DispatchSemaphore(value: 0)
    var stopFlagLock = os_unfair_lock()
    var stopSignaled = false
    let signalStop: () -> Void = {
        os_unfair_lock_lock(&stopFlagLock)
        let shouldSignal = !stopSignaled
        stopSignaled = true
        os_unfair_lock_unlock(&stopFlagLock)
        if shouldSignal { stopSem.signal() }
    }

    // Signal handlers for clean CoreAudio teardown
    signal(SIGINT, SIG_IGN)
    signal(SIGTERM, SIG_IGN)
    let sigQueue = DispatchQueue(label: "desk-audio-signals")
    let sigInt = DispatchSource.makeSignalSource(signal: SIGINT, queue: sigQueue)
    sigInt.setEventHandler { signalStop() }
    sigInt.resume()
    let sigTerm = DispatchSource.makeSignalSource(signal: SIGTERM, queue: sigQueue)
    sigTerm.setEventHandler { signalStop() }
    sigTerm.resume()

    // 1) Output engine: client mic PCM16 (stdin) -> explicitly bound outDev (BlackHole 2ch)
    let outEngine = AVAudioEngine()
    guard let outUnit = outEngine.outputNode.audioUnit else {
        throw NSError(domain: "DeskAudioBridge", code: 3, userInfo: [NSLocalizedDescriptionKey: "Missing output AudioUnit"])
    }
    try setUnitDevice(outUnit, deviceID: outDev.id)
    let hwOutFmt = outEngine.outputNode.outputFormat(forBus: 0)
    let outDevRate = hwOutFmt.sampleRate > 0 ? hwOutFmt.sampleRate : (outDev.sampleRate > 0 ? outDev.sampleRate : 48000.0)
    let outChannels = max(1, Int(hwOutFmt.channelCount))
    guard let renderFmt = AVAudioFormat(
        commonFormat: .pcmFormatFloat32,
        sampleRate: outDevRate,
        channels: AVAudioChannelCount(outChannels),
        interleaved: false
    ) else {
        throw NSError(domain: "DeskAudioBridge", code: 4, userInfo: [NSLocalizedDescriptionKey: "Invalid output AVAudioFormat"])
    }

    // Ring buffer: 1s capacity, silence skipped in 10ms blocks while more than 160ms is queued
    let ring = FloatRingBuffer(
        capacity: Int(outDevRate),
        maxQueued: Int(outDevRate * 0.16),
        quietBlock: Int(outDevRate * 0.01)
    )
    var scratchMono = [Float](repeating: 0, count: 4096)
    let sourceNode = AVAudioSourceNode(format: renderFmt) { _, _, frameCount, audioBufferList -> OSStatus in
        let n = Int(frameCount)
        if n > scratchMono.count {
            scratchMono = [Float](repeating: 0, count: n)
        }
        scratchMono.withUnsafeMutableBufferPointer { monoPtr in
            guard let base = monoPtr.baseAddress else { return }
            ring.pop(into: base, frameCount: n)
            let abl = UnsafeMutableAudioBufferListPointer(audioBufferList)
            for buf in abl {
                guard let mData = buf.mData else { continue }
                let dst = mData.assumingMemoryBound(to: Float.self)
                let numCh = max(1, Int(buf.mNumberChannels))
                if numCh == 1 {
                    memcpy(dst, base, n * MemoryLayout<Float>.size)
                } else {
                    for i in 0..<n {
                        let s = base[i]
                        for c in 0..<numCh {
                            dst[i * numCh + c] = s
                        }
                    }
                }
            }
        }
        return noErr
    }
    outEngine.attach(sourceNode)
    outEngine.connect(sourceNode, to: outEngine.mainMixerNode, format: renderFmt)
    outEngine.mainMixerNode.outputVolume = 1.0
    try outEngine.start()

    // 2) Capture engine: explicitly bound inDev (BlackHole 16ch) -> client speaker PCM16 (stdout)
    let capEngine = AVAudioEngine()
    guard let capUnit = capEngine.inputNode.audioUnit else {
        outEngine.stop()
        throw NSError(domain: "DeskAudioBridge", code: 5, userInfo: [NSLocalizedDescriptionKey: "Missing input AudioUnit"])
    }
    try setUnitDevice(capUnit, deviceID: inDev.id)
    let hwInFmt = capEngine.inputNode.outputFormat(forBus: 0)
    let inDevRate = hwInFmt.sampleRate > 0 ? hwInFmt.sampleRate : (inDev.sampleRate > 0 ? inDev.sampleRate : 48000.0)

    let stdoutQueue = StdoutQueue(maxChunks: 64) { signalStop() }
    stdoutQueue.startWriterThread()

    let outResampler = StreamResampler(from: inDevRate, to: Double(clientOutRate))
    let hangoverLimit = Int(Double(clientOutRate) * Double(max(0, hangoverMs)) / 1000.0)
    var hangoverRemaining = 0
    var pendingPcm = Data()
    let targetOutBytes = max(960, (clientOutRate * 2 * 40) / 1000) // ~40ms PCM16 mono chunk

    capEngine.inputNode.installTap(onBus: 0, bufferSize: 1024, format: hwInFmt) { buffer, _ in
        let frames = Int(buffer.frameLength)
        guard frames > 0, let floatData = buffer.floatChannelData else { return }
        let chCount = Int(buffer.format.channelCount)
        var mono = [Float](repeating: 0, count: frames)
        var peak: Float = 0
        if chCount >= 2 {
            let c0 = floatData[0]
            let c1 = floatData[1]
            for i in 0..<frames {
                let s = 0.5 * (c0[i] + c1[i])
                mono[i] = s
                let a = abs(s)
                if a > peak { peak = a }
            }
        } else {
            let c0 = floatData[0]
            for i in 0..<frames {
                let s = c0[i]
                mono[i] = s
                let a = abs(s)
                if a > peak { peak = a }
            }
        }

        let resampled = outResampler.process(mono)
        guard !resampled.isEmpty else { return }

        if silenceThreshold > 0 {
            if peak > silenceThreshold {
                hangoverRemaining = hangoverLimit
            } else if hangoverRemaining > 0 {
                hangoverRemaining = max(0, hangoverRemaining - resampled.count)
            } else {
                if !pendingPcm.isEmpty {
                    stdoutQueue.enqueue(pendingPcm)
                    pendingPcm.removeAll(keepingCapacity: true)
                }
                return
            }
        }

        var pcm16 = [Int16](repeating: 0, count: resampled.count)
        for i in 0..<resampled.count {
            let clamped = max(-1.0, min(1.0, resampled[i]))
            let scaled = clamped < 0 ? clamped * 32768.0 : clamped * 32767.0
            pcm16[i] = Int16(scaled.rounded()).littleEndian
        }
        pcm16.withUnsafeBytes { bytes in
            pendingPcm.append(contentsOf: bytes)
        }
        if pendingPcm.count >= targetOutBytes {
            stdoutQueue.enqueue(pendingPcm)
            pendingPcm.removeAll(keepingCapacity: true)
        }
    }
    try capEngine.start()

    // 3) Stdin reader thread: client mic PCM16 -> resampler -> ring buffer -> BlackHole 2ch
    let inResampler = StreamResampler(from: Double(clientInRate), to: outDevRate)
    let stdinThread = Thread {
        var readBuf = [UInt8](repeating: 0, count: 4096)
        var carryByte: UInt8? = nil
        while true {
            let n = Darwin.read(STDIN_FILENO, &readBuf, readBuf.count)
            if n == 0 {
                signalStop()
                return
            }
            if n < 0 {
                if errno == EINTR { continue }
                signalStop()
                return
            }
            var bytes = [UInt8]()
            bytes.reserveCapacity(n + (carryByte != nil ? 1 : 0))
            if let carry = carryByte {
                bytes.append(carry)
                carryByte = nil
            }
            bytes.append(contentsOf: readBuf[0..<n])
            if bytes.count % 2 != 0 {
                carryByte = bytes.removeLast()
            }
            let sampleCount = bytes.count / 2
            guard sampleCount > 0 else { continue }
            var floats = [Float](repeating: 0, count: sampleCount)
            for i in 0..<sampleCount {
                let lo = UInt16(bytes[i * 2])
                let hi = UInt16(bytes[i * 2 + 1])
                let raw = Int16(bitPattern: lo | (hi << 8))
                floats[i] = Float(raw) / 32768.0
            }
            let up = inResampler.process(floats)
            ring.push(up)
        }
    }
    stdinThread.name = "desk-audio-stdin"
    stdinThread.start()

    emitStderrJson([
        "event": "ready",
        "inDevice": inDev.name,
        "outDevice": outDev.name,
        "inDevRate": inDevRate,
        "outDevRate": outDevRate,
        "clientInRate": clientInRate,
        "clientOutRate": clientOutRate,
    ])

    stopSem.wait()

    capEngine.inputNode.removeTap(onBus: 0)
    capEngine.stop()
    outEngine.stop()
    stdoutQueue.close()
    sigInt.cancel()
    sigTerm.cancel()
}

// MARK: - CLI Entrypoint

func argVal(_ args: [String], _ flag: String) -> String? {
    guard let idx = args.firstIndex(of: flag), idx + 1 < args.count else { return nil }
    return args[idx + 1]
}

@main
enum DeskAudioBridgeCLI {
    static func main() {
        let args = CommandLine.arguments
        if args.count < 2 || args[1] == "list" {
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
            do {
                let data = try encoder.encode(listDevices())
                print(String(data: data, encoding: .utf8)!)
            } catch {
                emitStderrJson(["event": "error", "message": error.localizedDescription])
                exit(1)
            }
        } else if args[1] == "duplex" {
            guard let inName = argVal(args, "--in"), let outName = argVal(args, "--out") else {
                fputs("Usage: desk-audio-bridge duplex --in <capture-dev> --out <playback-dev> [--in-rate 16000] [--out-rate 24000] [--silence-threshold 0.0004] [--hangover-ms 450]\n", stderr)
                exit(2)
            }
            let inRate = Int(argVal(args, "--in-rate") ?? "16000") ?? 16000
            let outRate = Int(argVal(args, "--out-rate") ?? "24000") ?? 24000
            let silenceThreshold = Float(argVal(args, "--silence-threshold") ?? "0.0004") ?? 0.0004
            let hangoverMs = Int(argVal(args, "--hangover-ms") ?? "450") ?? 450
            guard (8000...48000).contains(inRate), (8000...48000).contains(outRate) else {
                emitStderrJson(["event": "error", "message": "Sample rates must be between 8000 and 48000"])
                exit(2)
            }
            do {
                try runDuplex(
                    inName: inName,
                    outName: outName,
                    clientInRate: inRate,
                    clientOutRate: outRate,
                    silenceThreshold: max(0, silenceThreshold),
                    hangoverMs: max(0, min(5000, hangoverMs))
                )
            } catch {
                emitStderrJson(["event": "error", "message": error.localizedDescription])
                exit(1)
            }
        } else {
            fputs("Unknown subcommand: \(args[1])\n", stderr)
            exit(2)
        }
    }
}
