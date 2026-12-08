import CoreAudio
import Darwin
import Foundation

// MARK: - BlackHole Loopback Unity Gain Enforcement & Live Guard

struct GainRestoration {
    let scope: String
    let previousScalar: Double
    let previousMuted: Bool
}

func isBlackHoleLoopbackDevice(_ device: AudioDeviceInfo) -> Bool {
    device.uid.hasPrefix("BlackHole") || device.name.hasPrefix("BlackHole")
}

func ensureLoopbackUnityGainForScope(
    device: AudioDeviceInfo,
    scope: AudioObjectPropertyScope,
    scopeLabel: String,
    channelCount: Int
) -> GainRestoration? {
    guard isBlackHoleLoopbackDevice(device) else { return nil }

    var didRestore = false
    var anyMuted = false
    var minScalar: Float32? = nil
    let maxElement = max(0, channelCount)

    for element in 0...maxElement {
        let elem = AudioObjectPropertyElement(element)

        var muteAddr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyMute,
            mScope: scope,
            mElement: elem
        )
        var elementMuted = false
        var muteSettable = false
        if AudioObjectHasProperty(device.id, &muteAddr) {
            var mutedVal: UInt32 = 0
            var size = UInt32(MemoryLayout<UInt32>.size)
            if AudioObjectGetPropertyData(device.id, &muteAddr, 0, nil, &size, &mutedVal) == noErr {
                if mutedVal != 0 {
                    elementMuted = true
                    anyMuted = true
                }
            }
            var isSettable: DarwinBoolean = false
            if AudioObjectIsPropertySettable(device.id, &muteAddr, &isSettable) == noErr {
                muteSettable = isSettable.boolValue
            }
        }

        var volAddr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyVolumeScalar,
            mScope: scope,
            mElement: elem
        )
        var elementNeedsGain = false
        var volSettable = false
        if AudioObjectHasProperty(device.id, &volAddr) {
            var scalarVal: Float32 = 1.0
            var size = UInt32(MemoryLayout<Float32>.size)
            if AudioObjectGetPropertyData(device.id, &volAddr, 0, nil, &size, &scalarVal) == noErr {
                let safeScalar: Float32 = scalarVal.isFinite ? scalarVal : 0.0
                if let curMin = minScalar {
                    if safeScalar < curMin { minScalar = safeScalar }
                } else {
                    minScalar = safeScalar
                }
                if safeScalar < 0.99 {
                    elementNeedsGain = true
                }
            }
            var isSettable: DarwinBoolean = false
            if AudioObjectIsPropertySettable(device.id, &volAddr, &isSettable) == noErr {
                volSettable = isSettable.boolValue
            }
        }

        if elementMuted && muteSettable {
            var unmute: UInt32 = 0
            let status = AudioObjectSetPropertyData(
                device.id,
                &muteAddr,
                0,
                nil,
                UInt32(MemoryLayout<UInt32>.size),
                &unmute
            )
            if status == noErr {
                didRestore = true
            }
        }

        if elementNeedsGain && volSettable {
            var unity: Float32 = 1.0
            let status = AudioObjectSetPropertyData(
                device.id,
                &volAddr,
                0,
                nil,
                UInt32(MemoryLayout<Float32>.size),
                &unity
            )
            if status == noErr {
                didRestore = true
            }
        }
    }

    guard didRestore else { return nil }
    let rawScalar = Double(minScalar ?? 1.0)
    let roundedScalar = (rawScalar * 10000.0).rounded() / 10000.0
    return GainRestoration(
        scope: scopeLabel,
        previousScalar: roundedScalar,
        previousMuted: anyMuted
    )
}

@discardableResult
func ensureLoopbackUnityGain(device: AudioDeviceInfo, phase: String = "startup") -> [GainRestoration] {
    guard isBlackHoleLoopbackDevice(device) else { return [] }
    let scopes: [(AudioObjectPropertyScope, String, Int)] = [
        (kAudioObjectPropertyScopeInput, "in", device.inputChannels),
        (kAudioObjectPropertyScopeOutput, "out", device.outputChannels),
    ]
    var restored: [GainRestoration] = []
    for (scope, label, chCount) in scopes {
        if let res = ensureLoopbackUnityGainForScope(
            device: device,
            scope: scope,
            scopeLabel: label,
            channelCount: chCount
        ) {
            restored.append(res)
            emitStderrJson([
                "event": "gain_restored",
                "phase": phase,
                "device": device.name,
                "scope": res.scope,
                "previousScalar": res.previousScalar,
                "previousMuted": res.previousMuted,
            ])
        }
    }
    return restored
}

final class LoopbackGainGuard {
    private struct Registration {
        let deviceID: AudioDeviceID
        var address: AudioObjectPropertyAddress
        let block: AudioObjectPropertyListenerBlock
    }

    private let devices: [AudioDeviceInfo]
    private let queue = DispatchQueue(label: "desk-audio-gain-guard")
    private var registrations: [Registration] = []
    private var lastLogNsByKey: [String: UInt64] = [:]
    private var stopLock = os_unfair_lock()
    private var stopped = false

    init(devices: [AudioDeviceInfo]) {
        var seen = Set<AudioDeviceID>()
        var filtered: [AudioDeviceInfo] = []
        for dev in devices {
            guard isBlackHoleLoopbackDevice(dev), !seen.contains(dev.id) else { continue }
            seen.insert(dev.id)
            filtered.append(dev)
        }
        self.devices = filtered
    }

    private func isStopped() -> Bool {
        os_unfair_lock_lock(&stopLock)
        let val = stopped
        os_unfair_lock_unlock(&stopLock)
        return val
    }

    func start() {
        guard !devices.isEmpty else { return }
        let selectors: [AudioObjectPropertySelector] = [
            kAudioDevicePropertyVolumeScalar,
            kAudioDevicePropertyMute,
        ]
        for dev in devices {
            let scopes: [(AudioObjectPropertyScope, String, Int)] = [
                (kAudioObjectPropertyScopeInput, "in", dev.inputChannels),
                (kAudioObjectPropertyScopeOutput, "out", dev.outputChannels),
            ]
            for (scope, label, chCount) in scopes {
                for selector in selectors {
                    var addr = AudioObjectPropertyAddress(
                        mSelector: selector,
                        mScope: scope,
                        mElement: kAudioObjectPropertyElementWildcard
                    )
                    let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
                        guard let self = self, !self.isStopped() else { return }
                        self.handlePropertyChanged(
                            device: dev,
                            scope: scope,
                            scopeLabel: label,
                            channelCount: chCount
                        )
                    }
                    let status = AudioObjectAddPropertyListenerBlock(dev.id, &addr, queue, block)
                    if status == noErr {
                        registrations.append(Registration(deviceID: dev.id, address: addr, block: block))
                    }
                }
            }
        }
        queue.sync {
            guard !self.isStopped() else { return }
            for dev in self.devices {
                let scopes: [(AudioObjectPropertyScope, String, Int)] = [
                    (kAudioObjectPropertyScopeInput, "in", dev.inputChannels),
                    (kAudioObjectPropertyScopeOutput, "out", dev.outputChannels),
                ]
                for (scope, label, chCount) in scopes {
                    self.handlePropertyChanged(
                        device: dev,
                        scope: scope,
                        scopeLabel: label,
                        channelCount: chCount
                    )
                }
            }
        }
    }

    private func handlePropertyChanged(
        device: AudioDeviceInfo,
        scope: AudioObjectPropertyScope,
        scopeLabel: String,
        channelCount: Int
    ) {
        guard let res = ensureLoopbackUnityGainForScope(
            device: device,
            scope: scope,
            scopeLabel: scopeLabel,
            channelCount: channelCount
        ) else {
            return
        }
        let nowNs = DispatchTime.now().uptimeNanoseconds
        let key = "\(device.id):\(scopeLabel)"
        let lastNs = lastLogNsByKey[key] ?? 0
        if lastNs == 0 || (nowNs >= lastNs && (nowNs - lastNs) >= 1_000_000_000) {
            lastLogNsByKey[key] = nowNs
            emitStderrJson([
                "event": "gain_restored",
                "phase": "live",
                "device": device.name,
                "scope": res.scope,
                "previousScalar": res.previousScalar,
                "previousMuted": res.previousMuted,
            ])
        }
    }

    func stop() {
        os_unfair_lock_lock(&stopLock)
        let alreadyStopped = stopped
        stopped = true
        os_unfair_lock_unlock(&stopLock)
        guard !alreadyStopped else { return }

        for i in 0..<registrations.count {
            var addr = registrations[i].address
            _ = AudioObjectRemovePropertyListenerBlock(
                registrations[i].deviceID,
                &addr,
                queue,
                registrations[i].block
            )
        }
        registrations.removeAll()
        queue.sync {}
    }
}
