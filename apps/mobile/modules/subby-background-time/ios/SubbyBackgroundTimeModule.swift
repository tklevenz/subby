import ExpoModulesCore
import UIKit

/**
 * iOS suspends an app seconds after it leaves the screen. A background task asks for time to finish a sync
 * (about 30 s); the system ends it with the expiration handler if the sync takes longer.
 */
public class SubbyBackgroundTimeModule: Module {
  private var task: UIBackgroundTaskIdentifier = .invalid

  public func definition() -> ModuleDefinition {
    Name("SubbyBackgroundTime")

    Function("begin") { (_: Int) in
      DispatchQueue.main.async { self.beginTask() }
    }

    Function("end") {
      DispatchQueue.main.async { self.endTask() }
    }

    // A reload (development) or teardown mustn't leave a task open.
    OnDestroy {
      DispatchQueue.main.async { self.endTask() }
    }
  }

  private func beginTask() {
    guard task == .invalid else { return }
    task = UIApplication.shared.beginBackgroundTask(withName: "subby-finish-sync") { [weak self] in
      self?.endTask()
    }
  }

  private func endTask() {
    guard task != .invalid else { return }
    UIApplication.shared.endBackgroundTask(task)
    task = .invalid
  }
}
