// Darwin per-process I/O accounting, not a physical SSD endurance counter.
import Darwin
import Foundation

guard CommandLine.arguments.count == 2, let pid = Int32(CommandLine.arguments[1]), pid > 1 else { exit(2) }
var info = rusage_info_v4()
let result = withUnsafeMutableBytes(of: &info) {
  proc_pid_rusage(pid, RUSAGE_INFO_V4, $0.baseAddress?.assumingMemoryBound(to: rusage_info_t?.self))
}
guard result == 0 else { exit(1) }
print("{\"pid\":\(pid),\"readBytes\":\(info.ri_diskio_bytesread),\"writeBytes\":\(info.ri_diskio_byteswritten)}")
