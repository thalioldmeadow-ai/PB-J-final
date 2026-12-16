import Foundation
import Capacitor
import WidgetKit

/// Hands the Home Screen widgets their copy of the data and collects the taps
/// made on them.
///
/// The web app calls this (src/widgets/service.ts). Everything is kept in the
/// App Group the widgets share, never anywhere else:
/// - `widget.snapshot`: the plain JSON the widgets draw, written only while the
///   vault is unlocked and removed when it locks.
/// - `widget.pendingActions`: taps from the widgets that the app has not yet
///   saved into the encrypted vault.
/// - `widget.theme`: the colours of the app's chosen theme. Not private, so it
///   stays after signing out and the widgets keep matching the app.
@objc(WidgetBridgePlugin)
public class WidgetBridgePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "WidgetBridgePlugin"
    public let jsName = "WidgetBridge"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "setSnapshot", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearSnapshot", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setTheme", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "takePendingActions", returnType: CAPPluginReturnPromise)
    ]

    static let snapshotKey = "widget.snapshot"
    static let pendingKey = "widget.pendingActions"
    static let themeKey = "widget.theme"

    private var defaults: UserDefaults? {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "PBJAppGroup") as? String,
              !group.isEmpty else { return nil }
        return UserDefaults(suiteName: group)
    }

    @objc func setSnapshot(_ call: CAPPluginCall) {
        guard let json = call.getString("json"), let defaults = defaults else {
            call.reject("The widget App Group is not set up.")
            return
        }
        defaults.set(json, forKey: Self.snapshotKey)
        WidgetCenter.shared.reloadAllTimelines()
        call.resolve()
    }

    @objc func clearSnapshot(_ call: CAPPluginCall) {
        defaults?.removeObject(forKey: Self.snapshotKey)
        WidgetCenter.shared.reloadAllTimelines()
        call.resolve()
    }

    @objc func setTheme(_ call: CAPPluginCall) {
        guard let json = call.getString("json"), let defaults = defaults else {
            call.reject("The widget App Group is not set up.")
            return
        }
        if defaults.string(forKey: Self.themeKey) != json {
            defaults.set(json, forKey: Self.themeKey)
            WidgetCenter.shared.reloadAllTimelines()
        }
        call.resolve()
    }

    @objc func takePendingActions(_ call: CAPPluginCall) {
        guard let defaults = defaults else {
            call.resolve(["json": "[]"])
            return
        }
        let json = defaults.string(forKey: Self.pendingKey) ?? "[]"
        defaults.removeObject(forKey: Self.pendingKey)
        call.resolve(["json": json])
    }
}
