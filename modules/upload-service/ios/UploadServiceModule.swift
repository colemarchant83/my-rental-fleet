import ExpoModulesCore
import UIKit

public class UploadServiceModule: Module {
  private var taskId: UIBackgroundTaskIdentifier = .invalid

  public func definition() -> ModuleDefinition {
    Name("UploadService")

    Function("start") {
      if self.taskId != .invalid { return }
      self.taskId = UIApplication.shared.beginBackgroundTask(withName: "myrentalfleet-upload") { [weak self] in
        self?.endTask()
      }
    }

    Function("stop") {
      self.endTask()
    }
  }

  private func endTask() {
    if taskId == .invalid { return }
    UIApplication.shared.endBackgroundTask(taskId)
    taskId = .invalid
  }
}
