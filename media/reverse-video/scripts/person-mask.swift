// Writes a person mask for every PNG frame in a folder: person-mask <frames> <masks>
import CoreImage
import Vision

let args = CommandLine.arguments
let source = URL(fileURLWithPath: args[1]), target = URL(fileURLWithPath: args[2])
let context = CIContext()
let request = VNGeneratePersonSegmentationRequest()
request.qualityLevel = .accurate
request.outputPixelFormat = kCVPixelFormatType_OneComponent8
let frames = try FileManager.default.contentsOfDirectory(at: source, includingPropertiesForKeys: nil)
  .filter { $0.pathExtension == "png" }.sorted { $0.path < $1.path }
for frame in frames {
  let image = CIImage(contentsOf: frame)!
  try VNImageRequestHandler(ciImage: image).perform([request])
  let mask = CIImage(cvPixelBuffer: request.results!.first!.pixelBuffer)
  let scaled = mask.transformed(by: CGAffineTransform(
    scaleX: image.extent.width / mask.extent.width, y: image.extent.height / mask.extent.height))
  try context.writePNGRepresentation(of: scaled, to: target.appendingPathComponent(frame.lastPathComponent),
    format: .L8, colorSpace: CGColorSpace(name: CGColorSpace.linearGray)!)
}
