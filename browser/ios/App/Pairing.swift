@preconcurrency import AVFoundation
import CoreImage.CIFilterBuiltins
import SwiftUI

struct Pairing: View {
    private struct Invitation {
        let code: String
        let expires: Date
        let names: String
    }

    let engine: SyncEngine
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    @State private var selected: Set<String>
    @State private var code = ""
    @State private var generated: Invitation?
    @State private var scanner = false
    @State private var scanned = false
    @State private var copied = false
    @State private var busy = false
    @State private var confirm = false
    @State private var error: String?
    @FocusState private var pasting: Bool

    init(engine: SyncEngine) {
        self.engine = engine
        _selected = State(initialValue: Set(engine.current.map { [$0.id] } ?? []))
    }

    var body: some View {
        NavigationStack {
            Group {
                if let generated {
                    invitation(generated)
                } else {
                    options
                }
            }
            .navigationTitle(generated == nil ? "Pair a device" : "Pairing code")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }.disabled(busy)
                }
            }
            .interactiveDismissDisabled(busy)
            .onChange(of: phase) { _, phase in
                if phase != .active { generated = nil }
            }
            .onChange(of: engine.spaces.map(\.id)) { _, ids in
                selected.formIntersection(ids)
                generated = nil
            }
            .sheet(
                isPresented: $scanner,
                onDismiss: {
                    if scanned {
                        scanned = false
                        confirm = true
                    }
                }
            ) {
                NavigationStack {
                    Scanner { result in
                        scanner = false
                        switch result {
                        case .success(let value):
                            code = value
                            scanned = true
                        case .failure(let failure): error = failure.localizedDescription
                        }
                    }
                    .background(.black)
                    .overlay {
                        Image(systemName: "viewfinder").resizable().scaledToFit().fontWeight(.ultraLight)
                            .foregroundStyle(.white).opacity(0.85).padding(44)
                            .accessibilityHidden(true)
                    }
                    .overlay(alignment: .bottom) {
                        Text("Point the camera at the other device’s Executor Browse code.")
                            .multilineTextAlignment(.center)
                            .font(.callout.weight(.medium))
                            .padding(16).background(.regularMaterial, in: RoundedRectangle(cornerRadius: 18))
                            .padding()
                    }
                    .navigationTitle("Scan QR code").navigationBarTitleDisplayMode(.inline)
                    .toolbar { Button("Cancel") { scanner = false } }
                }
            }
            .alert("Pair with this device?", isPresented: $confirm) {
                Button("Cancel", role: .cancel) {}
                Button("Pair and sync") { join() }
            } message: {
                Text(
                    "Only pair with a device you trust. Both devices can read and change sign-ins and browsing data in shared Spaces."
                )
            }
            .alert(
                "Pairing unavailable",
                isPresented: Binding(
                    get: { error != nil && !scanner }, set: { if !$0 { error = nil } })
            ) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(error ?? "")
            }
        }
    }

    private var options: some View {
        List {
            Section {
                VStack(spacing: 8) {
                    Button {
                        pasting = false
                        scanner = true
                    } label: {
                        Label("Scan QR code", systemImage: "qrcode.viewfinder")
                            .font(.headline)
                            .foregroundStyle(Color(.systemBackground))
                            .frame(maxWidth: .infinity, minHeight: 52)
                            .background(.tint, in: RoundedRectangle(cornerRadius: 16))
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    HStack(spacing: 12) {
                        SecureField("Paste sq-pair: code", text: $code)
                            .textContentType(.oneTimeCode)
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                            .submitLabel(.go).focused($pasting)
                            .onSubmit { if ready { review() } }
                        Button(action: review) {
                            Text("Join").font(.body.weight(.semibold))
                                .frame(minWidth: 48, minHeight: 44).contentShape(Rectangle())
                        }
                        .buttonStyle(.borderless)
                        .disabled(!ready)
                    }
                    .padding(.horizontal, 8)
                }
                .listRowInsets(EdgeInsets(top: 12, leading: 12, bottom: 6, trailing: 12))
            } header: {
                Text("Use a code from another device")
            } footer: {
                Text("The other device chooses which Spaces to share.")
            }
            Section {
                ForEach(engine.spaces) { space in
                    let chosen = selected.contains(space.id)
                    Button {
                        if chosen { selected.remove(space.id) } else { selected.insert(space.id) }
                    } label: {
                        HStack(spacing: 12) {
                            SpaceBadge(space: space)
                            Text(space.name).fontWeight(.medium)
                            Spacer()
                            Image(systemName: chosen ? "checkmark.circle.fill" : "circle")
                                .font(.title2).foregroundStyle(chosen ? space.tint : .secondary)
                        }.frame(minHeight: 44).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(space.name)
                    .accessibilityAddTraits(chosen ? .isSelected : [])
                    .listRowInsets(EdgeInsets(top: 8, leading: 18, bottom: 8, trailing: 18))
                }
                Button(action: create) {
                    Label("Generate pairing code", systemImage: "qrcode")
                        .font(.body.weight(.semibold)).frame(maxWidth: .infinity, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .disabled(selected.isEmpty)
                .opacity(selected.isEmpty ? 0.45 : 1)
                .listRowInsets(EdgeInsets(top: 7, leading: 16, bottom: 7, trailing: 16))
            } header: {
                Text("Share from this iPhone")
            } footer: {
                Label(
                    "Pairing turns on sync. Only share with devices you trust to read and change your sign-ins and browsing data.",
                    systemImage: "lock.shield"
                )
                .labelStyle(.titleAndIcon)
            }
        }
        .scrollDismissesKeyboard(.interactively)
        .disabled(busy)
        .overlay {
            if busy {
                ProgressView().padding(24).background(
                    .regularMaterial, in: RoundedRectangle(cornerRadius: 20))
            }
        }
    }

    private func invitation(_ ticket: Invitation) -> some View {
        ScrollView {
            VStack(spacing: 16) {
                Text("Scan with Executor Browse on your other device.")
                    .font(.headline).multilineTextAlignment(.center)
                if let qr = Self.qr(ticket.code) {
                    Image(uiImage: qr).interpolation(.none).resizable().scaledToFit()
                        .padding(20).background(.white, in: RoundedRectangle(cornerRadius: 22))
                        .frame(maxWidth: 294)
                        .accessibilityLabel("Private pairing QR code")
                } else {
                    Text("This code is too long for a QR image. Copy it to pair instead.")
                        .multilineTextAlignment(.center)
                }
                VStack(spacing: 5) {
                    Text("Sharing \(ticket.names)").font(.subheadline.weight(.medium))
                    HStack(spacing: 5) {
                        Text("Single use · Expires in")
                        Text(ticket.expires, style: .timer).monospacedDigit().fixedSize()
                    }
                    .font(.footnote).foregroundStyle(.secondary)
                }
                Button {
                    UIPasteboard.general.setItems(
                        [["public.utf8-plain-text": ticket.code]],
                        options: [.localOnly: true, .expirationDate: ticket.expires])
                    copied = true
                } label: {
                    Label(
                        copied ? "Copied" : "Copy private code",
                        systemImage: copied ? "checkmark" : "doc.on.doc"
                    )
                    .fontWeight(.semibold).padding(.horizontal, 10)
                }
                .buttonStyle(.borderedProminent).controlSize(.large).foregroundStyle(Color(.systemBackground))
                Button("Hide code") { generated = nil }.frame(minHeight: 44)
            }
            .padding(20).frame(maxWidth: .infinity)
        }
        .background(Color(.systemGroupedBackground))
        .task(id: ticket.expires) {
            do {
                try await Task.sleep(for: .seconds(max(0, ticket.expires.timeIntervalSinceNow)))
                generated = nil
                error = "This code expired. Generate a new one to pair."
            } catch is CancellationError {
                // Hiding the code cancels its timer.
            } catch {
                generated = nil
            }
        }
    }

    private var ready: Bool {
        let value = code.trimmingCharacters(in: .whitespacesAndNewlines)
        return value.hasPrefix("sq-pair:") && value.count > "sq-pair:".count
    }

    private func review() {
        pasting = false
        confirm = true
    }

    private func create() {
        busy = true
        pasting = false
        copied = false
        let ids = selected
        let names = engine.spaces.filter { ids.contains($0.id) }.map(\.name).joined(separator: ", ")
        engine.perform {
            defer { busy = false }
            do {
                let expires = Date().addingTimeInterval(15 * 60)
                let ticket = try await engine.ticket(ids)
                if phase == .active { generated = Invitation(code: ticket, expires: expires, names: names) }
            } catch { self.error = error.localizedDescription }
        }
    }

    private func join() {
        busy = true
        engine.perform {
            defer { busy = false }
            do {
                try await engine.join(code)
                code = ""
                dismiss()
            } catch { self.error = "Check the code, network and other device, then try again." }
        }
    }

    static func qr(_ value: String) -> UIImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(value.utf8)
        filter.correctionLevel = "M"
        guard let image = filter.outputImage?.transformed(by: CGAffineTransform(scaleX: 6, y: 6)),
            let cg = CIContext().createCGImage(image, from: image.extent)
        else { return nil }
        return UIImage(cgImage: cg)
    }
}

private struct Scanner: UIViewControllerRepresentable {
    let completion: (Result<String, Error>) -> Void

    func makeUIViewController(context: Context) -> Camera {
        let camera = Camera()
        camera.completion = completion
        return camera
    }

    func updateUIViewController(_ uiViewController: Camera, context: Context) {}

    final class Camera: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
        private let session = AVCaptureSession()
        private let queue = DispatchQueue(label: "app.squishy.camera")
        private lazy var preview = AVCaptureVideoPreviewLayer(session: session)
        var completion: ((Result<String, Error>) -> Void)?

        override func viewDidLoad() {
            super.viewDidLoad()
            preview.videoGravity = .resizeAspectFill
            view.layer.addSublayer(preview)
            Task {
                guard await AVCaptureDevice.requestAccess(for: .video),
                    let device = AVCaptureDevice.default(for: .video),
                    let input = try? AVCaptureDeviceInput(device: device),
                    session.canAddInput(input), completion != nil
                else {
                    finish(.failure(BrowserError("Camera unavailable. Paste the code instead.")))
                    return
                }
                session.addInput(input)
                let output = AVCaptureMetadataOutput()
                guard session.canAddOutput(output) else {
                    finish(.failure(BrowserError("QR scanning isn’t available.")))
                    return
                }
                session.addOutput(output)
                output.setMetadataObjectsDelegate(self, queue: .main)
                output.metadataObjectTypes = [.qr]
                queue.async { [session] in session.startRunning() }
            }
        }

        override func viewDidLayoutSubviews() {
            super.viewDidLayoutSubviews()
            preview.frame = view.bounds
        }

        override func viewDidDisappear(_ animated: Bool) {
            super.viewDidDisappear(animated)
            completion = nil
            queue.async { [session] in session.stopRunning() }
        }

        private func finish(_ result: Result<String, Error>) {
            completion?(result)
            completion = nil
        }

        nonisolated func metadataOutput(
            _ output: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject],
            from connection: AVCaptureConnection
        ) {
            guard let code = (objects.first as? AVMetadataMachineReadableCodeObject)?.stringValue,
                code.hasPrefix("sq-pair:")
            else { return }
            Task { @MainActor in finish(.success(code)) }
        }
    }
}
