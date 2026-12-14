// Host-only Vulkan model: GPU work stays pending until its own fence is waited.
// It checks live descriptor/image handles and byte-for-byte mapped buffer
// snapshots. This is synchronization regression coverage, not a GPU/WSI
// performance benchmark.
#include "render_thread.h"
#include "process_memory_budget.h"
#include <condition_variable>
#include <mutex>
#include <future>
#include <thread>
#include <algorithm>
#include <cassert>
#include <cstdio>
#include <map>
#include <set>
#include <utility>
#include <vulkan/vulkan_android.h>

// Gate present deterministically: tests do not use sleeps for ordering.
static std::mutex presentMutex;
static std::condition_variable presentWake;
static bool blockPresent{}, enteredPresent{};
static std::thread::id hostLane=std::this_thread::get_id();
static std::atomic<int> snapshotPins{}, snapshotDrops{}, fallbackCalls{};
static std::mutex pinMutex;
static std::condition_variable pinWake;
namespace mock {
uint64_t counter = 1;
uint64_t imageAllocations = 0;
static bool allowGrayAlpha = true, graySource = false, colorCell = false;
static uint64_t grayViews = 0;
template <class T> T make() { return reinterpret_cast<T>(++counter); }
template <class T> uint64_t id(T handle) {
  return reinterpret_cast<uint64_t>(handle);
}
struct Command {
  std::set<uint64_t> resources;
  std::set<VkBuffer> buffers;
};
struct Fence {
  bool signaled{}, pending{};
  VkCommandBuffer command{};
  std::set<uint64_t> resources;
  std::map<VkDeviceMemory, std::vector<uint8_t>> snapshots;
};
struct Descriptor {
  VkImage image{};
  VkBuffer buffer{};
};
struct Submission {
  VkFence fence;
  VkCommandBuffer command;
  VkSemaphore acquired;
};
std::map<VkFence, Fence> fences;
std::map<VkSemaphore, bool> semaphores;
std::map<VkCommandBuffer, Command> commands;
std::map<VkDeviceMemory, std::vector<uint8_t>> memory;
std::map<VkBuffer, VkDeviceMemory> buffers;
std::map<VkImage, VkDeviceMemory> imageMemory;
std::map<VkImageView, VkImage> views;
std::map<VkFramebuffer, VkImage> framebuffers;
std::map<VkDescriptorSet, Descriptor> descriptors;
std::map<uint64_t, uint64_t> sizes;
std::vector<VkImage> swapImages;
std::map<uint32_t, VkSemaphore> presentSemaphores;
std::vector<VkFence> waits;
std::vector<VkSemaphore> acquired;
std::vector<Submission> submissions;
uint32_t nextImage{}, rebuilds{}, drains{}, capMax{};
bool budgetedSwapchain{};
bool failBegin{}, failEnd{}, failSubmit{}, failDrain{};
std::function<VkResult()> onCreateInstance;
VkResult acquireResult = VK_SUCCESS, presentResult = VK_SUCCESS;
void assertUnused(uint64_t resource) {
  for (auto &[f, state] : fences)
    assert(!state.pending || !state.resources.count(resource));
}
void verifyPending() {
  for (auto &[f, state] : fences)
    if (state.pending)
      for (auto &[allocation, bytes] : state.snapshots)
        assert(memory.at(allocation) == bytes);
}
} // namespace mock
using namespace mock;

extern "C" VKAPI_ATTR VkResult VKAPI_CALL vkAcquireNextImageKHR(
    VkDevice device, VkSwapchainKHR swapchain, uint64_t timeout,
    VkSemaphore semaphore, VkFence fence, uint32_t *pImageIndex) {
  verifyPending();
  if (acquireResult != VK_SUCCESS) {
    auto result = std::exchange(acquireResult, VK_SUCCESS);
    return result;
  }
  *pImageIndex = nextImage++ % swapImages.size();
  if (presentSemaphores.count(*pImageIndex)) {
    semaphores.at(presentSemaphores.at(*pImageIndex)) = false;
    presentSemaphores.erase(*pImageIndex);
  }
  assert(!semaphores.at(semaphore));
  semaphores.at(semaphore) = true;
  acquired.push_back(semaphore);
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL vkAllocateCommandBuffers(
    VkDevice device, const VkCommandBufferAllocateInfo *pAllocateInfo,
    VkCommandBuffer *pCommandBuffers) {
  for (uint32_t i = 0; i < pAllocateInfo->commandBufferCount; ++i) {
    pCommandBuffers[i] = make<VkCommandBuffer>();
    commands[pCommandBuffers[i]] = {};
  }
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL vkAllocateDescriptorSets(
    VkDevice device, const VkDescriptorSetAllocateInfo *pAllocateInfo,
    VkDescriptorSet *pDescriptorSets) {
  for (uint32_t i = 0; i < pAllocateInfo->descriptorSetCount; ++i)
    pDescriptorSets[i] = make<VkDescriptorSet>();
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL vkAllocateMemory(
    VkDevice device, const VkMemoryAllocateInfo *pAllocateInfo,
    const VkAllocationCallbacks *pAllocator, VkDeviceMemory *pMemory) {
  *pMemory = make<VkDeviceMemory>();
  memory[*pMemory].resize(pAllocateInfo->allocationSize);
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL vkBeginCommandBuffer(
    VkCommandBuffer commandBuffer, const VkCommandBufferBeginInfo *pBeginInfo) {
  if (failBegin) {
    failBegin = false;
    return VK_ERROR_OUT_OF_HOST_MEMORY;
  }
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL
vkBindBufferMemory(VkDevice device, VkBuffer buffer, VkDeviceMemory memory,
                   VkDeviceSize memoryOffset) {
  buffers[buffer] = memory;
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL
vkBindImageMemory(VkDevice device, VkImage image, VkDeviceMemory memory,
                  VkDeviceSize memoryOffset) {
  imageMemory[image] = memory;
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR void VKAPI_CALL vkCmdBeginRenderPass(
    VkCommandBuffer commandBuffer,
    const VkRenderPassBeginInfo *pRenderPassBegin, VkSubpassContents contents) {
  commands.at(commandBuffer)
      .resources.insert(id(framebuffers.at(pRenderPassBegin->framebuffer)));
}

extern "C" VKAPI_ATTR void VKAPI_CALL vkCmdBindDescriptorSets(
    VkCommandBuffer commandBuffer, VkPipelineBindPoint pipelineBindPoint,
    VkPipelineLayout layout, uint32_t firstSet, uint32_t descriptorSetCount,
    const VkDescriptorSet *pDescriptorSets, uint32_t dynamicOffsetCount,
    const uint32_t *pDynamicOffsets) {
  for (uint32_t i = 0; i < descriptorSetCount; ++i) {
    auto descriptor = descriptors.at(pDescriptorSets[i]);
    commands.at(commandBuffer).resources.insert(id(pDescriptorSets[i]));
    commands.at(commandBuffer).resources.insert(id(descriptor.image));
    commands.at(commandBuffer).resources.insert(id(descriptor.buffer));
    commands.at(commandBuffer).buffers.insert(descriptor.buffer);
  }
}

extern "C" VKAPI_ATTR void VKAPI_CALL
vkCmdBindPipeline(VkCommandBuffer commandBuffer,
                  VkPipelineBindPoint pipelineBindPoint, VkPipeline pipeline) {}

extern "C" VKAPI_ATTR void VKAPI_CALL
vkCmdBlitImage(VkCommandBuffer commandBuffer, VkImage srcImage,
               VkImageLayout srcImageLayout, VkImage dstImage,
               VkImageLayout dstImageLayout, uint32_t regionCount,
               const VkImageBlit *pRegions, VkFilter filter) {
  commands.at(commandBuffer).resources.insert(id(srcImage));
}

extern "C" VKAPI_ATTR void VKAPI_CALL vkCmdCopyBufferToImage(
    VkCommandBuffer commandBuffer, VkBuffer srcBuffer, VkImage dstImage,
    VkImageLayout dstImageLayout, uint32_t regionCount,
    const VkBufferImageCopy *pRegions) {
  commands.at(commandBuffer).resources.insert(id(srcBuffer));
  commands.at(commandBuffer).resources.insert(id(dstImage));
  commands.at(commandBuffer).buffers.insert(srcBuffer);
}

extern "C" VKAPI_ATTR void VKAPI_CALL vkCmdDraw(VkCommandBuffer commandBuffer,
                                                uint32_t vertexCount,
                                                uint32_t instanceCount,
                                                uint32_t firstVertex,
                                                uint32_t firstInstance) {}

extern "C" VKAPI_ATTR void VKAPI_CALL
vkCmdEndRenderPass(VkCommandBuffer commandBuffer) {}

extern "C" VKAPI_ATTR void VKAPI_CALL vkCmdPipelineBarrier(
    VkCommandBuffer commandBuffer, VkPipelineStageFlags srcStageMask,
    VkPipelineStageFlags dstStageMask, VkDependencyFlags dependencyFlags,
    uint32_t memoryBarrierCount, const VkMemoryBarrier *pMemoryBarriers,
    uint32_t bufferMemoryBarrierCount,
    const VkBufferMemoryBarrier *pBufferMemoryBarriers,
    uint32_t imageMemoryBarrierCount,
    const VkImageMemoryBarrier *pImageMemoryBarriers) {}

extern "C" VKAPI_ATTR void VKAPI_CALL
vkCmdPushConstants(VkCommandBuffer commandBuffer, VkPipelineLayout layout,
                   VkShaderStageFlags stageFlags, uint32_t offset,
                   uint32_t size, const void *pValues) {}

extern "C" VKAPI_ATTR void VKAPI_CALL
vkCmdSetScissor(VkCommandBuffer commandBuffer, uint32_t firstScissor,
                uint32_t scissorCount, const VkRect2D *pScissors) {}

extern "C" VKAPI_ATTR void VKAPI_CALL
vkCmdSetViewport(VkCommandBuffer commandBuffer, uint32_t firstViewport,
                 uint32_t viewportCount, const VkViewport *pViewports) {}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL vkCreateAndroidSurfaceKHR(
    VkInstance instance, const VkAndroidSurfaceCreateInfoKHR *pCreateInfo,
    const VkAllocationCallbacks *pAllocator, VkSurfaceKHR *pSurface) {
  *pSurface = make<VkSurfaceKHR>();
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL
vkCreateBuffer(VkDevice device, const VkBufferCreateInfo *pCreateInfo,
               const VkAllocationCallbacks *pAllocator, VkBuffer *pBuffer) {
  *pBuffer = make<VkBuffer>();
  sizes[id(*pBuffer)] = pCreateInfo->size;
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL vkCreateCommandPool(
    VkDevice device, const VkCommandPoolCreateInfo *pCreateInfo,
    const VkAllocationCallbacks *pAllocator, VkCommandPool *pCommandPool) {
  *pCommandPool = make<VkCommandPool>();
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL vkCreateDescriptorPool(
    VkDevice device, const VkDescriptorPoolCreateInfo *pCreateInfo,
    const VkAllocationCallbacks *pAllocator,
    VkDescriptorPool *pDescriptorPool) {
  *pDescriptorPool = make<VkDescriptorPool>();
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL vkCreateDescriptorSetLayout(
    VkDevice device, const VkDescriptorSetLayoutCreateInfo *pCreateInfo,
    const VkAllocationCallbacks *pAllocator,
    VkDescriptorSetLayout *pSetLayout) {
  *pSetLayout = make<VkDescriptorSetLayout>();
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL vkCreateDevice(
    VkPhysicalDevice physicalDevice, const VkDeviceCreateInfo *pCreateInfo,
    const VkAllocationCallbacks *pAllocator, VkDevice *pDevice) {
  *pDevice = make<VkDevice>();
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL
vkCreateFence(VkDevice device, const VkFenceCreateInfo *pCreateInfo,
              const VkAllocationCallbacks *pAllocator, VkFence *pFence) {
  *pFence = make<VkFence>();
  fences[*pFence].signaled =
      (pCreateInfo->flags & VK_FENCE_CREATE_SIGNALED_BIT);
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL vkCreateFramebuffer(
    VkDevice device, const VkFramebufferCreateInfo *pCreateInfo,
    const VkAllocationCallbacks *pAllocator, VkFramebuffer *pFramebuffer) {
  *pFramebuffer = make<VkFramebuffer>();
  framebuffers[*pFramebuffer] = views.at(pCreateInfo->pAttachments[0]);
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL vkCreateGraphicsPipelines(
    VkDevice device, VkPipelineCache pipelineCache, uint32_t createInfoCount,
    const VkGraphicsPipelineCreateInfo *pCreateInfos,
    const VkAllocationCallbacks *pAllocator, VkPipeline *pPipelines) {
  for (uint32_t i = 0; i < createInfoCount; ++i)
    pPipelines[i] = make<VkPipeline>();
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL
vkCreateImage(VkDevice device, const VkImageCreateInfo *pCreateInfo,
              const VkAllocationCallbacks *pAllocator, VkImage *pImage) {
  ++imageAllocations;
  *pImage = make<VkImage>();
  sizes[id(*pImage)] =
      uint64_t(pCreateInfo->extent.width) * pCreateInfo->extent.height *
      (pCreateInfo->format == VK_FORMAT_R8G8_UNORM ? 2 : 4);
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL
vkCreateImageView(VkDevice device, const VkImageViewCreateInfo *pCreateInfo,
                  const VkAllocationCallbacks *pAllocator, VkImageView *pView) {
  if (pCreateInfo->format == VK_FORMAT_R8G8_UNORM) {
    const auto &c = pCreateInfo->components;
    assert(allowGrayAlpha && c.r==VK_COMPONENT_SWIZZLE_R &&
           c.g==VK_COMPONENT_SWIZZLE_R && c.b==VK_COMPONENT_SWIZZLE_R &&
           c.a==VK_COMPONENT_SWIZZLE_G);
    ++grayViews;
  }
  *pView = make<VkImageView>();
  views[*pView] = pCreateInfo->image;
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL vkCreateInstance(
    const VkInstanceCreateInfo *pCreateInfo,
    const VkAllocationCallbacks *pAllocator, VkInstance *pInstance) {
  if (onCreateInstance) {
    const VkResult result = onCreateInstance();
    if (result != VK_SUCCESS) return result;
  }
  *pInstance = make<VkInstance>();
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL vkCreatePipelineLayout(
    VkDevice device, const VkPipelineLayoutCreateInfo *pCreateInfo,
    const VkAllocationCallbacks *pAllocator,
    VkPipelineLayout *pPipelineLayout) {
  *pPipelineLayout = make<VkPipelineLayout>();
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL vkCreateRenderPass(
    VkDevice device, const VkRenderPassCreateInfo *pCreateInfo,
    const VkAllocationCallbacks *pAllocator, VkRenderPass *pRenderPass) {
  *pRenderPass = make<VkRenderPass>();
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL
vkCreateSampler(VkDevice device, const VkSamplerCreateInfo *pCreateInfo,
                const VkAllocationCallbacks *pAllocator, VkSampler *pSampler) {
  *pSampler = make<VkSampler>();
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL vkCreateSemaphore(
    VkDevice device, const VkSemaphoreCreateInfo *pCreateInfo,
    const VkAllocationCallbacks *pAllocator, VkSemaphore *pSemaphore) {
  *pSemaphore = make<VkSemaphore>();
  semaphores[*pSemaphore] = false;
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL vkCreateShaderModule(
    VkDevice device, const VkShaderModuleCreateInfo *pCreateInfo,
    const VkAllocationCallbacks *pAllocator, VkShaderModule *pShaderModule) {
  *pShaderModule = make<VkShaderModule>();
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL vkCreateSwapchainKHR(
    VkDevice device, const VkSwapchainCreateInfoKHR *pCreateInfo,
    const VkAllocationCallbacks *pAllocator, VkSwapchainKHR *pSwapchain) {
  assert(pCreateInfo->presentMode == VK_PRESENT_MODE_FIFO_KHR);
  assert(pCreateInfo->minImageCount == (capMax == 2 || budgetedSwapchain ? 2 : 3));
  ++rebuilds;
  *pSwapchain = make<VkSwapchainKHR>();
  swapImages.clear();
  presentSemaphores.clear();
  for (uint32_t i = 0; i < pCreateInfo->minImageCount; ++i)
    swapImages.push_back(make<VkImage>());
  nextImage = 0;
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR void VKAPI_CALL vkDestroyBuffer(
    VkDevice device, VkBuffer buffer, const VkAllocationCallbacks *pAllocator) {
  assertUnused(id(buffer));
  buffers.erase(buffer);
  sizes.erase(id(buffer));
}

extern "C" VKAPI_ATTR void VKAPI_CALL
vkDestroyCommandPool(VkDevice device, VkCommandPool commandPool,
                     const VkAllocationCallbacks *pAllocator) {}

extern "C" VKAPI_ATTR void VKAPI_CALL
vkDestroyDescriptorPool(VkDevice device, VkDescriptorPool descriptorPool,
                        const VkAllocationCallbacks *pAllocator) {}

extern "C" VKAPI_ATTR void VKAPI_CALL vkDestroyDescriptorSetLayout(
    VkDevice device, VkDescriptorSetLayout descriptorSetLayout,
    const VkAllocationCallbacks *pAllocator) {}

extern "C" VKAPI_ATTR void VKAPI_CALL
vkDestroyDevice(VkDevice device, const VkAllocationCallbacks *pAllocator) {}

extern "C" VKAPI_ATTR void VKAPI_CALL vkDestroyFence(
    VkDevice device, VkFence fence, const VkAllocationCallbacks *pAllocator) {
  assert(!fences.at(fence).pending);
  fences.erase(fence);
}

extern "C" VKAPI_ATTR void VKAPI_CALL
vkDestroyFramebuffer(VkDevice device, VkFramebuffer framebuffer,
                     const VkAllocationCallbacks *pAllocator) {
  assertUnused(id(framebuffers.at(framebuffer)));
  framebuffers.erase(framebuffer);
}

extern "C" VKAPI_ATTR void VKAPI_CALL vkDestroyImage(
    VkDevice device, VkImage image, const VkAllocationCallbacks *pAllocator) {
  assertUnused(id(image));
  imageMemory.erase(image);
  sizes.erase(id(image));
}

extern "C" VKAPI_ATTR void VKAPI_CALL
vkDestroyImageView(VkDevice device, VkImageView imageView,
                   const VkAllocationCallbacks *pAllocator) {
  assertUnused(id(views.at(imageView)));
  views.erase(imageView);
}

extern "C" VKAPI_ATTR void VKAPI_CALL vkDestroyInstance(
    VkInstance instance, const VkAllocationCallbacks *pAllocator) {}

extern "C" VKAPI_ATTR void VKAPI_CALL
vkDestroyPipeline(VkDevice device, VkPipeline pipeline,
                  const VkAllocationCallbacks *pAllocator) {}

extern "C" VKAPI_ATTR void VKAPI_CALL
vkDestroyPipelineLayout(VkDevice device, VkPipelineLayout pipelineLayout,
                        const VkAllocationCallbacks *pAllocator) {}

extern "C" VKAPI_ATTR void VKAPI_CALL
vkDestroyRenderPass(VkDevice device, VkRenderPass renderPass,
                    const VkAllocationCallbacks *pAllocator) {}

extern "C" VKAPI_ATTR void VKAPI_CALL
vkDestroySampler(VkDevice device, VkSampler sampler,
                 const VkAllocationCallbacks *pAllocator) {}

extern "C" VKAPI_ATTR void VKAPI_CALL
vkDestroySemaphore(VkDevice device, VkSemaphore semaphore,
                   const VkAllocationCallbacks *pAllocator) {
  assert(!semaphores.at(semaphore));
  semaphores.erase(semaphore);
}

extern "C" VKAPI_ATTR void VKAPI_CALL
vkDestroyShaderModule(VkDevice device, VkShaderModule shaderModule,
                      const VkAllocationCallbacks *pAllocator) {}

extern "C" VKAPI_ATTR void VKAPI_CALL
vkDestroySurfaceKHR(VkInstance instance, VkSurfaceKHR surface,
                    const VkAllocationCallbacks *pAllocator) {}

extern "C" VKAPI_ATTR void VKAPI_CALL
vkDestroySwapchainKHR(VkDevice device, VkSwapchainKHR swapchain,
                      const VkAllocationCallbacks *pAllocator) {
  assert(presentSemaphores.empty());
  swapImages.clear();
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL vkDeviceWaitIdle(VkDevice device) {
  verifyPending();
  for (auto &[f, state] : fences) {
    state.pending = false;
    state.signaled = true;
  }
  for (auto &[s, signaled] : semaphores)
    signaled = false;
  presentSemaphores.clear();
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL
vkEndCommandBuffer(VkCommandBuffer commandBuffer) {
  if (failEnd) {
    failEnd = false;
    return VK_ERROR_OUT_OF_HOST_MEMORY;
  }
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL
vkEnumerateInstanceVersion(uint32_t *pApiVersion) {
  *pApiVersion = VK_API_VERSION_1_1;
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL
vkEnumeratePhysicalDevices(VkInstance instance, uint32_t *pPhysicalDeviceCount,
                           VkPhysicalDevice *pPhysicalDevices) {
  *pPhysicalDeviceCount = 1;
  if (pPhysicalDevices)
    *pPhysicalDevices = make<VkPhysicalDevice>();
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL vkFreeDescriptorSets(
    VkDevice device, VkDescriptorPool descriptorPool,
    uint32_t descriptorSetCount, const VkDescriptorSet *pDescriptorSets) {
  for (uint32_t i = 0; i < descriptorSetCount; ++i) {
    assertUnused(id(pDescriptorSets[i]));
    descriptors.erase(pDescriptorSets[i]);
  }
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR void VKAPI_CALL
vkFreeMemory(VkDevice device, VkDeviceMemory memory,
             const VkAllocationCallbacks *pAllocator) {
  assertUnused(id(memory));
  mock::memory.erase(memory);
}

extern "C" VKAPI_ATTR void VKAPI_CALL
vkGetBufferMemoryRequirements(VkDevice device, VkBuffer buffer,
                              VkMemoryRequirements *pMemoryRequirements) {
  *pMemoryRequirements = {sizes.at(id(buffer)), 4, 1};
}

extern "C" VKAPI_ATTR void VKAPI_CALL
vkGetDeviceQueue(VkDevice device, uint32_t queueFamilyIndex,
                 uint32_t queueIndex, VkQueue *pQueue) {
  *pQueue = make<VkQueue>();
}

extern "C" VKAPI_ATTR void VKAPI_CALL vkGetImageMemoryRequirements(
    VkDevice device, VkImage image, VkMemoryRequirements *pMemoryRequirements) {
  *pMemoryRequirements = {sizes.at(id(image)), 4, 1};
}

extern "C" VKAPI_ATTR void VKAPI_CALL vkGetPhysicalDeviceFormatProperties(
    VkPhysicalDevice physicalDevice, VkFormat format,
    VkFormatProperties *pFormatProperties) {
  *pFormatProperties = {};
  if (format==VK_FORMAT_R8G8_UNORM && !allowGrayAlpha) return;
  pFormatProperties->optimalTilingFeatures = ~VkFormatFeatureFlags{0};
}

extern "C" VKAPI_ATTR void VKAPI_CALL vkGetPhysicalDeviceMemoryProperties(
    VkPhysicalDevice physicalDevice,
    VkPhysicalDeviceMemoryProperties *pMemoryProperties) {
  *pMemoryProperties = {};
  pMemoryProperties->memoryTypeCount = 1;
  pMemoryProperties->memoryTypes[0].propertyFlags =
      VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT |
      VK_MEMORY_PROPERTY_HOST_COHERENT_BIT |
      VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT;
}

extern "C" VKAPI_ATTR void VKAPI_CALL vkGetPhysicalDeviceProperties(
    VkPhysicalDevice physicalDevice, VkPhysicalDeviceProperties *pProperties) {
  *pProperties = {};
  pProperties->limits.maxPushConstantsSize = 128;
  pProperties->limits.maxStorageBufferRange = 16 * 1024 * 1024;
}

extern "C" VKAPI_ATTR void VKAPI_CALL vkGetPhysicalDeviceQueueFamilyProperties(
    VkPhysicalDevice physicalDevice, uint32_t *pQueueFamilyPropertyCount,
    VkQueueFamilyProperties *pQueueFamilyProperties) {
  *pQueueFamilyPropertyCount = 1;
  if (pQueueFamilyProperties)
    pQueueFamilyProperties[0].queueFlags = VK_QUEUE_GRAPHICS_BIT;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL
vkGetPhysicalDeviceSurfaceCapabilitiesKHR(
    VkPhysicalDevice physicalDevice, VkSurfaceKHR surface,
    VkSurfaceCapabilitiesKHR *pSurfaceCapabilities) {
  *pSurfaceCapabilities = {};
  pSurfaceCapabilities->minImageCount = 2;
  pSurfaceCapabilities->maxImageCount = capMax;
  pSurfaceCapabilities->currentExtent = {32, 32};
  pSurfaceCapabilities->supportedUsageFlags = VK_IMAGE_USAGE_TRANSFER_DST_BIT;
  pSurfaceCapabilities->supportedCompositeAlpha =
      VK_COMPOSITE_ALPHA_PRE_MULTIPLIED_BIT_KHR;
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL vkGetPhysicalDeviceSurfaceFormatsKHR(
    VkPhysicalDevice physicalDevice, VkSurfaceKHR surface,
    uint32_t *pSurfaceFormatCount, VkSurfaceFormatKHR *pSurfaceFormats) {
  *pSurfaceFormatCount = 1;
  if (pSurfaceFormats)
    *pSurfaceFormats = {VK_FORMAT_R8G8B8A8_UNORM,
                        VK_COLOR_SPACE_SRGB_NONLINEAR_KHR};
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL vkGetPhysicalDeviceSurfaceSupportKHR(
    VkPhysicalDevice physicalDevice, uint32_t queueFamilyIndex,
    VkSurfaceKHR surface, VkBool32 *pSupported) {
  *pSupported = VK_TRUE;
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL vkGetSwapchainImagesKHR(
    VkDevice device, VkSwapchainKHR swapchain, uint32_t *pSwapchainImageCount,
    VkImage *pSwapchainImages) {
  *pSwapchainImageCount = swapImages.size();
  if (pSwapchainImages)
    std::copy(swapImages.begin(), swapImages.end(), pSwapchainImages);
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL
vkMapMemory(VkDevice device, VkDeviceMemory memory, VkDeviceSize offset,
            VkDeviceSize size, VkMemoryMapFlags flags, void **ppData) {
  *ppData = mock::memory.at(memory).data() + offset;
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL
vkQueuePresentKHR(VkQueue queue, const VkPresentInfoKHR *pPresentInfo) {
  {
    std::unique_lock lock(presentMutex);
    if(blockPresent) {
      enteredPresent=true; presentWake.notify_all();
      presentWake.wait(lock,[]{return !blockPresent;});
    }
  }
  assert(pPresentInfo->waitSemaphoreCount == 1);
  auto semaphore = *pPresentInfo->pWaitSemaphores;
  assert(semaphores.at(semaphore));
  presentSemaphores[*pPresentInfo->pImageIndices] = semaphore;
  auto result = presentResult;
  presentResult = VK_SUCCESS;
  return result;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL
vkQueueSubmit(VkQueue queue, uint32_t submitCount, const VkSubmitInfo *pSubmits,
              VkFence fence) {
  verifyPending();
  if (failSubmit) {
    failSubmit = false;
    return VK_ERROR_OUT_OF_HOST_MEMORY;
  }
  assert(submitCount == 1);
  if (failDrain && pSubmits[0].commandBufferCount == 0)
    return VK_ERROR_DEVICE_LOST;
  auto &submit = pSubmits[0];
  for (uint32_t i = 0; i < submit.waitSemaphoreCount; ++i) {
    assert(semaphores.at(submit.pWaitSemaphores[i]));
    semaphores.at(submit.pWaitSemaphores[i]) = false;
  }
  for (uint32_t i = 0; i < submit.signalSemaphoreCount; ++i) {
    assert(!semaphores.at(submit.pSignalSemaphores[i]));
    semaphores.at(submit.pSignalSemaphores[i]) = true;
  }
  auto &state = fences.at(fence);
  assert(!state.signaled && !state.pending);
  state = {};
  state.pending = true;
  if (submit.commandBufferCount) {
    assert(submit.commandBufferCount == 1);
    state.command = *submit.pCommandBuffers;
    state.resources = commands.at(state.command).resources;
    for (auto buffer : commands.at(state.command).buffers) {
      auto allocation = buffers.at(buffer);
      state.resources.insert(id(allocation));
      state.snapshots[allocation] = mock::memory.at(allocation);
    }
    submissions.push_back({fence, state.command, *submit.pWaitSemaphores});
  } else
    ++drains;
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL vkResetCommandBuffer(
    VkCommandBuffer commandBuffer, VkCommandBufferResetFlags flags) {
  for (auto &[f, state] : fences)
    assert(!state.pending || state.command != commandBuffer);
  commands.at(commandBuffer) = {};
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL
vkResetFences(VkDevice device, uint32_t fenceCount, const VkFence *pFences) {
  for (uint32_t i = 0; i < fenceCount; ++i) {
    assert(!fences.at(pFences[i]).pending);
    fences.at(pFences[i]).signaled = false;
  }
  return VK_SUCCESS;
}

extern "C" VKAPI_ATTR void VKAPI_CALL vkUnmapMemory(VkDevice device,
                                                    VkDeviceMemory memory) {}

extern "C" VKAPI_ATTR void VKAPI_CALL vkUpdateDescriptorSets(
    VkDevice device, uint32_t descriptorWriteCount,
    const VkWriteDescriptorSet *pDescriptorWrites, uint32_t descriptorCopyCount,
    const VkCopyDescriptorSet *pDescriptorCopies) {
  for (uint32_t i = 0; i < descriptorWriteCount; ++i) {
    auto &write = pDescriptorWrites[i];
    assertUnused(id(write.dstSet));
    if (write.dstBinding == 0)
      descriptors[write.dstSet].image = views.at(write.pImageInfo->imageView);
    else
      descriptors[write.dstSet].buffer = write.pBufferInfo->buffer;
  }
}

extern "C" VKAPI_ATTR VkResult VKAPI_CALL
vkWaitForFences(VkDevice device, uint32_t fenceCount, const VkFence *pFences,
                VkBool32 waitAll, uint64_t timeout) {
  verifyPending();
  for (uint32_t i = 0; i < fenceCount; ++i) {
    assert(fences.at(pFences[i]).pending || fences.at(pFences[i]).signaled);
    waits.push_back(pFences[i]);
    fences.at(pFences[i]).pending = false;
    fences.at(pFences[i]).signaled = true;
  }
  return VK_SUCCESS;
}

static uint64_t textureRevision = 1;
static int32_t droppedTexture = -1;
static uint64_t liveFontEpoch = 77;
extern "C" int32_t pod_runtime_texture_for_handle(PodRuntime *, int32_t handle,
                                                  PodTextureView *out) {
  assert(std::this_thread::get_id()==hostLane);
  static const uint8_t pixels[] = {0, 1};
  static const uint8_t palette[1024] = {0, 0, 255, 255, 0, 255, 0, 128};
  if (handle < 0x10000 || handle == droppedTexture)
    return 1;
  if (graySource) {
    static const uint8_t line[1024]={0,1,0,1};
    static const uint8_t colors[1024]={0,0,0,0, 192,192,192,77};
    *out = {handle, textureRevision, line, sizeof(line), 32, 32, 5,
            handle == 0x1cafe ? palette : colors, sizeof(colors), 1};
    return 0;
  }
  *out = {handle, textureRevision, pixels,          2, 2, 1,
          5,      palette,         sizeof(palette), 0};
  return 0;
}
extern "C" int32_t pod_runtime_font(PodRuntime *, uint32_t slot,
                                    PodFontView *out) {
  assert(std::this_thread::get_id()==hostLane);
  static const uint8_t pixels[] = {64, 128, 255, 32, 10, 20,
                                   30, 40,  1,   2,  3,  4};
  if (slot != 2)
    return 1;
  *out = {2, 1, 1, 1, 1, 2, 3, pixels, sizeof(pixels)};
  return 0;
}
extern "C" uint64_t pod_runtime_font_epoch(PodRuntime *, uint32_t slot) {
  assert(std::this_thread::get_id()==hostLane);
  return slot == 2 ? liveFontEpoch : 0;
}
extern "C" int32_t pod_runtime_glyph(PodRuntime *runtime, uint32_t slot,
                                     uint32_t glyph, PodGlyphView *out) {
  PodFontView font{};
  if (pod_runtime_font(runtime, slot, &font) || glyph >= font.glyph_count)
    return 1;
  if (colorCell && glyph == 1) {
    static const uint8_t rgba[] = {68,16,123,192, 12,34,56,255, 3,4,5,10, 255,255,255,255};
    *out = {rgba, sizeof(rgba)};
    return 0;
  }
  *out = {font.bitmap + glyph * 4, 4};
  return 0;
}
struct PodRenderSnapshot {
  std::vector<uint32_t> words;
  uint64_t hash{}, revision{};
  uint8_t texels[2]{0,1};
  uint8_t palette[1024]{0,0,255,255,0,255,0,128};
  uint8_t glyphs[12]{64,128,255,32,10,20,30,40,1,2,3,4};
};
extern "C" void pod_render_snapshot_destroy(PodRenderSnapshot* s) {if(s) {
  {std::lock_guard lock(pinMutex);--snapshotPins;++snapshotDrops;}
  pinWake.notify_all();delete s;
}}
extern "C" int32_t pod_render_snapshot_draw_list(const PodRenderSnapshot* s,PodDrawList* out) {
  *out={s->words.data(),s->words.size(),s->hash,s->hash,1};return 0;
}
extern "C" int32_t pod_render_snapshot_texture(const PodRenderSnapshot* s,int32_t handle,PodTextureView* out) {
  if(handle<0x10000)return 1;
  *out={handle,s->revision,s->texels,2,2,1,5,s->palette,1024,0};return 0;
}
extern "C" int32_t pod_render_snapshot_font(const PodRenderSnapshot* s,uint32_t slot,PodFontView* out) {
  if(slot!=2)return 1;*out={2,1,1,1,1,2,3,s->glyphs,12};return 0;
}
extern "C" uint64_t pod_render_snapshot_font_epoch(const PodRenderSnapshot*,uint32_t slot) {return slot==2?77:0;}
extern "C" int32_t pod_render_snapshot_glyph(PodRenderSnapshot* s,uint32_t slot,uint32_t glyph,PodGlyphView* out) {
  if(slot!=2||glyph>=3)return 1;*out={s->glyphs+glyph*4,4};return 0;
}
extern "C" int32_t pod_render_snapshot_rgba(const PodRenderSnapshot*,uint32_t,uint8_t* out,size_t n) {
  assert(std::this_thread::get_id()!=hostLane);++fallbackCalls;std::fill(out,out+n,42);return 0;
}
// These host tests exercise Vulkan ownership. The Rust raster-slide tests
// independently compare the transformed draw commands with the source scene.
extern "C" PodRasterSlide* pod_raster_slide_create(const PodRenderSnapshot*,int32_t,int32_t,int32_t,int32_t) {
  assert(false && "unexpected slide in Vulkan ownership test");return nullptr;
}
extern "C" void pod_raster_slide_destroy(PodRasterSlide* slide) {assert(!slide);}
extern "C" int32_t pod_raster_slide_update(PodRasterSlide*,int32_t,PodDrawList*) {
  assert(false && "unexpected slide in Vulkan ownership test");return 1;
}
static RenderThread::Snapshot pinned(const std::vector<uint32_t>& words,uint64_t hash) {
  ++snapshotPins;return RenderThread::Snapshot(new PodRenderSnapshot{words,hash,textureRevision});
}
static void awaitPins(int count) {
  std::unique_lock lock(pinMutex);
  assert(pinWake.wait_for(lock,std::chrono::seconds(5),[&]{return snapshotPins==count;}));
}
static void gatePresent() {std::lock_guard lock(presentMutex);blockPresent=true;enteredPresent=false;}
static void awaitPresent() {
  std::unique_lock lock(presentMutex);
  assert(presentWake.wait_for(lock,std::chrono::seconds(5),[]{return enteredPresent;}));
}
static void releasePresent() {std::lock_guard lock(presentMutex);blockPresent=false;presentWake.notify_all();}
static uint32_t xy(int x, int y) {
  return uint16_t(x) | (uint32_t(uint16_t(y)) << 16);
}
static PodRuntime *runtime = reinterpret_cast<PodRuntime *>(1);
static bool draw(VulkanRenderer &renderer, const std::vector<uint32_t> &words,
                 uint64_t hash) {
  return renderer.submitDrawList(runtime,
                                 {words.data(), words.size(), hash, 0, 1});
}
static const std::vector<uint32_t> image = {
    4, 0x10007, xy(0, 0), xy(16, 16), 0, 0, 0x3f800000, 0x3f800000, 0xffffffff};
static std::vector<uint32_t> clippedImage(int radius) {
  return {11,
          xy(0, 0),
          xy(16, 16),
          std::bit_cast<uint32_t>(float(radius)),
          std::bit_cast<uint32_t>(float(radius)),
          4,
          0x10007,
          xy(0, 0),
          xy(16, 16),
          0,
          0,
          0x3f800000,
          0x3f800000,
          0xffffffff,
          6};
}
static const std::vector<uint32_t> rect = {1, xy(0, 0), xy(10, 10), 0xffffffff};
static std::vector<uint32_t> glyph(uint32_t index) {
  return {3, (1u << 16) | 2, 0xffffffff, xy(0, 0), index};
}

static void twoPendingFramesKeepBuffersAndTexturesAlive() {
  ANativeWindow window;
  {
    VulkanRenderer renderer(&window, 32, 32, 32, 32);
    assert(renderer.valid());
    auto before = submissions.size(), waitStart = waits.size();
    assert(draw(renderer, clippedImage(1), 1));
    auto first = submissions.back();
    assert(draw(renderer, clippedImage(2), 2));
    auto second = submissions.back();
    assert(submissions.size() == before + 2 && waits.size() == waitStart);
    assert(first.fence != second.fence && first.command != second.command &&
           first.acquired != second.acquired);
    auto alive = renderer.memoryStats();
    assert(alive.slots == 2 && alive.inFlightSlots == 2);
    assert(alive.liveTextures >= 1 && alive.liveTextureBytes >= 8);
    assert(alive.stagingCapacityBytes > 0 && alive.stagingAllocatedBytes >= alive.stagingCapacityBytes);
    assert(alive.clipAllocatedBytes > 0 && alive.rasterAllocatedBytes > 0);
    assert(alive.cpuImageBytes == 8); // The first upload and decoder share one buffer.
    assert(waits.size() == waitStart); // Sampling did not wait for/collect a fence.
    verifyPending(); // Frame 1's clip and upload data are unchanged by frame 2.

    VkImage oldTexture{};
    for (const auto &[texture, allocation] : imageMemory)
      if (sizes.at(id(texture)) == 8)
        oldTexture = texture;
    assert(oldTexture);
    ++textureRevision;
    assert(draw(renderer, clippedImage(3), 3));
    assert(imageMemory.count(oldTexture));
    auto retired = renderer.memoryStats();
    assert(retired.retiredTextures == 1 && retired.retiredTextureBytes == 8);
    // Frame 2 uses the resident GPU texture. Only the current revision
    // retains decoded CPU pixels after frame 1 has retired.
    assert(retired.cpuImageBytes == 8);

    assert(waits.size() == waitStart + 1 && waits.back() == first.fence);
    assert(submissions.back().command == first.command);
    assert(fences.at(second.fence).pending);
    verifyPending(); // Frame 2 still samples the prior texture revision.
    assert(draw(renderer, clippedImage(4), 4));
    assert(waits.back() == second.fence);
    assert(!imageMemory.count(oldTexture));
    assert(renderer.memoryStats().retiredTextures == 0);
    assert(renderer.memoryStats().cpuImageBytes == 8);
    assert(submissions.back().command == second.command);
  }
  assert(window.references == 1);
  assert(memory.empty() && buffers.empty() && imageMemory.empty() &&
         descriptors.empty());
}

static void glyphRevisionsCpuFallbackAndSurfaceRecovery() {
  ANativeWindow window;
  {
    VulkanRenderer renderer(&window, 32, 32, 32, 32);
    assert(draw(renderer, glyph(0), 10));
    assert(draw(renderer, glyph(1),
                11)); // Extends a page still sampled by slot 0.
    verifyPending();
    std::vector<uint8_t> pixels(renderer.rasterBytes(), 63);
    assert(renderer.submitRgba(pixels.data(), pixels.size(), 12));
    assert(draw(renderer, glyph(2), 13));
    verifyPending();
    auto rebuildStart = rebuilds;
    renderer.replaceWindow(nullptr, 0, 0);
    assert(!renderer.valid());
    renderer.replaceWindow(&window, 32, 32);
    assert(renderer.valid() && rebuilds == rebuildStart + 1);
    assert(draw(renderer, rect, 14));
    acquireResult = VK_ERROR_OUT_OF_DATE_KHR;
    assert(!draw(renderer, rect, 15) && renderer.valid());
    assert(renderer.submitRgba(pixels.data(), pixels.size(), 15));
    presentResult = VK_ERROR_SURFACE_LOST_KHR;
    assert(!draw(renderer, glyph(0), 16) && renderer.valid());
    assert(
        draw(renderer, glyph(0),
             16)); // Successfully submitted upload remains ready after rebuild.
  }
  assert(window.references == 1);
  assert(memory.empty() && imageMemory.empty() && descriptors.empty());
}

static void errorsAfterAcquireConsumeSemaphoresBeforeFallback() {
  ANativeWindow window;
  VulkanRenderer renderer(&window, 32, 32, 32, 32);
  assert(draw(renderer, image, 20));
  for (int kind = 0; kind < 3; ++kind) {
    auto drainStart = drains;
    if (kind == 0)
      failBegin = true;
    if (kind == 1)
      failEnd = true;
    if (kind == 2)
      failSubmit = true;
    assert(!draw(renderer, glyph(kind), 21 + kind));
    assert(drains == drainStart + 1 && renderer.valid());
    std::vector<uint8_t> pixels(renderer.rasterBytes(), uint8_t(20 + kind));
    assert(renderer.submitRgba(pixels.data(), pixels.size(), 21 + kind));
  }
  assert(draw(renderer, image, 25));
  assert(
      !draw(renderer, image, 25)); // Unchanged frame does not wait or acquire.
}

static void textureBudgetIncludesAllInFlightVersions() {
  ANativeWindow window;
  VulkanRenderer renderer(&window, 32, 32, 32, 32);
  auto images = [](uint32_t first) {
    std::vector<uint32_t> words;
    for (uint32_t i = 0; i < 600; ++i) {
      auto command = image;
      command[1] = 0x10000 + first + i;
      words.insert(words.end(), command.begin(), command.end());
    }
    return words;
  };
  assert(draw(renderer, images(0), 30));
  const auto prior = submissions.back();
  auto waitStart = waits.size(), acquireStart = acquired.size();
  assert(!draw(renderer, images(600), 31));
  assert(fences.at(prior.fence).pending);
  assert(waits.size() == waitStart && acquired.size() == acquireStart);
  verifyPending(); // The cache must fail closed, never evict a sampled
                   // resource.
  std::vector<uint8_t> pixels(renderer.rasterBytes(), 120);
  assert(renderer.submitRgba(pixels.data(), pixels.size(), 31));
  assert(draw(renderer, images(600),
              32)); // Slot 0's old resources can now be evicted.
  assert(waits.back() == prior.fence);
}

static void aFailedDrainDisablesTheRendererWithoutWaitingAnUnsubmittedFence() {
  ANativeWindow window;
  VulkanRenderer renderer(&window, 32, 32, 32, 32);
  failSubmit = failDrain = true;
  assert(!draw(renderer, rect, 40));
  assert(!renderer.valid());
  failDrain = false;
}

static void overlappingRendererBootJoinsBeforeUseOrDestruction() {
  using namespace std::chrono_literals;
  for (int mode : {0, 1, 2}) {
    ANativeWindow window;
    std::promise<void> entered, proceed;
    auto gate = proceed.get_future();
    int completions = 0;
    onCreateInstance = [&] {
      entered.set_value();
      gate.wait();
      return mode == 1 ? VK_ERROR_INITIALIZATION_FAILED : VK_SUCCESS;
    };
    auto boot = std::async(std::launch::async, [&] {
      return std::make_unique<RenderThread>(&window, 32, 32, 32, 32,
          [&](bool valid, size_t bytes) {
            assert(valid == (mode != 1) && bytes == 32 * 32 * 4);
            ++completions;
          });
    });
    assert(entered.get_future().wait_for(5s) == std::future_status::ready);
    assert(boot.wait_for(5s) == std::future_status::ready);
    auto renderer = boot.get();
    assert(window.references > 1);
    auto joined = std::async(std::launch::async, [&] {
      if (mode != 2) {
        assert(renderer->waitUntilReady() == (mode == 0));
        assert(renderer->waitUntilReady() == (mode == 0));
      }
      renderer.reset(); // mode 2 cancels a boot with no guest or frames
    });
    assert(joined.wait_for(20ms) == std::future_status::timeout);
    proceed.set_value();
    assert(joined.wait_for(5s) == std::future_status::ready);
    joined.get();
    assert(window.references == 1 && completions == 1);
    onCreateInstance = {};
  }
}

static void boundedThreadHandoffAndLifecycle() {
  ANativeWindow window;
  {
    RenderThread renderer(&window,32,32,32,32);
    assert(renderer.valid());
    gatePresent();
    assert(renderer.handoff(pinned(image,101),101));
    awaitPresent(); // owner is blocked inside present, with no queue lock held
    const int dropped=snapshotDrops;
    assert(renderer.handoff(pinned(glyph(1),102),102));
    for(uint64_t i=103;i<=130;++i) assert(renderer.handoff(pinned(image,i),i));
    auto poll=renderer.poll(130);
    assert(poll.replaced==28 && snapshotDrops==dropped+28);
    assert(snapshotPins==2); // executing + exactly one pending
    // A queued lifecycle barrier cannot destroy resources until present exits.
    auto detach=std::async(std::launch::async,[&]{renderer.replaceWindow(nullptr,0,0);});
    // Wait-free handoff established above. The barrier itself must wait.
    awaitPins(1); // pending was discarded, so the owner control is queued
    assert(detach.wait_for(std::chrono::milliseconds(0))==std::future_status::timeout);
    releasePresent();detach.get();
    assert(snapshotPins==0 && !renderer.valid());
    assert(!renderer.handoff(pinned(rect,131),131));
    renderer.replaceWindow(&window,40,40);assert(renderer.valid());
    acquireResult=VK_ERROR_OUT_OF_DATE_KHR;
    gatePresent();
    assert(renderer.handoff(pinned(rect,132),132));
    awaitPresent(); releasePresent();
    renderer.setPaused(true); // cancels pending or drains executing, both legal
    assert(!renderer.handoff(pinned(rect,133),133));
    renderer.setPaused(false);
    // Force a decode failure; the worker must execute CPU fallback itself.
    gatePresent();
    auto before=fallbackCalls.load();
    assert(renderer.handoff(pinned({999},134),134));
    awaitPresent();
    assert(fallbackCalls==before+1);
    releasePresent();
    renderer.setPaused(true);
    assert(snapshotPins==0);
    renderer.setPaused(false);
    // Resize is acknowledged only after old present returns.
    gatePresent();
    assert(renderer.handoff(pinned(glyph(2),135),135));
    awaitPresent();
    assert(renderer.handoff(pinned(rect,136),136));
    auto resized=std::async(std::launch::async,[&]{renderer.replaceWindow(&window,48,48);});
    awaitPins(1);
    assert(resized.wait_for(std::chrono::milliseconds(0))==std::future_status::timeout);
    releasePresent();resized.get();
    assert(snapshotPins==0);
  }
  assert(snapshotPins==0 && window.references==1);
  auto renderer=std::make_unique<RenderThread>(&window,32,32,32,32);
  gatePresent();
  assert(renderer->handoff(pinned(rect,137),137));awaitPresent();
  assert(renderer->handoff(pinned(image,138),138));
  auto destroyed=std::async(std::launch::async,[&]{renderer.reset();});
  awaitPins(1);
  assert(destroyed.wait_for(std::chrono::milliseconds(0))==std::future_status::timeout);
  releasePresent();destroyed.get();
  assert(snapshotPins==0 && window.references==1);
}


// A paused TextureView can lose its last composed buffer without changing
// guest draw words. Reopening acceptance must produce an actual presentation.
static void unchangedSnapshotAfterPauseIsPresented() {
  ANativeWindow window{};
  RenderThread renderer(&window,32,32,32,32);
  gatePresent();
  assert(renderer.handoff(pinned(rect,401),401));
  awaitPresent();releasePresent();
  renderer.setPaused(true);
  renderer.poll(401);
  renderer.setPaused(false);
  assert(renderer.needsRedraw(401));
  assert(renderer.handoff(pinned(rect,401),402));
  awaitPins(0);
  auto resumed=renderer.poll(402);
  assert(resumed.completed.count==1);
  assert(resumed.completed.back().gpu || resumed.completed.back().cpu);
}


static void emptyReplacedAndDetachedSnapshotsRecover() {
  ANativeWindow window{};
  RenderThread renderer(&window,32,32,32,32);
  gatePresent();
  assert(renderer.handoff(pinned(rect,501),501));awaitPresent();
  // Only the newest snapshot survives; discarded transparent frames release
  // their pins immediately, without poisoning the next accepted content hash.
  const auto before=snapshotDrops.load();
  assert(renderer.handoff(pinned({},502),502));
  assert(renderer.handoff(pinned(rect,503),503));
  assert(snapshotDrops==before+1);
  releasePresent();awaitPins(0);
  assert(!renderer.needsRedraw(503));
  renderer.poll(503);
  // An empty list clears the transparent layer on the GPU. A later nonempty
  // snapshot must still be accepted and presented.
  const auto cpuBefore=fallbackCalls.load();
  gatePresent();assert(renderer.handoff(pinned({},504),504));
  awaitPresent();assert(fallbackCalls==cpuBefore);releasePresent();awaitPins(0);
  assert(renderer.poll(504).completed.back().gpu);
  gatePresent();assert(renderer.handoff(pinned(rect,505),505));
  awaitPresent();releasePresent();awaitPins(0);
  assert(renderer.poll(505).completed.back().gpu);
  renderer.replaceWindow(nullptr,0,0);
  assert(!renderer.handoff(pinned(rect,505),506));
  renderer.replaceWindow(&window,32,32);
  assert(renderer.needsRedraw(505));
  gatePresent();assert(renderer.handoff(pinned(rect,505),507));
  awaitPresent();releasePresent();awaitPins(0);
  assert(renderer.poll(507).completed.back().gpu);
}

static void cpuFallbackReservesBeforeAllocationAndReleasesOnPause() {
  auto& budget=podjs_memory::process;
  budget.configure(128000000);budget.sample(45000000,budget.sampleStart());
  ANativeWindow window{};
  RenderThread renderer(&window,32,32,32,32);
  assert(budget.reserve(podjs_memory::Scratch,6000000));
  auto before=fallbackCalls.load();
  assert(renderer.handoff(pinned({999},601),601));awaitPins(0);
  assert(fallbackCalls==before&&renderer.fallbackCapacityBytes()==0);
  budget.cancel(podjs_memory::Scratch,6000000);
  gatePresent();assert(renderer.handoff(pinned({999},602),602));awaitPresent();
  assert(fallbackCalls==before+1&&renderer.fallbackCapacityBytes()==renderer.rasterBytes());
  assert(budget.resident(podjs_memory::Scratch)==renderer.rasterBytes());
  releasePresent();awaitPins(0);
  gatePresent();assert(renderer.handoff(pinned(rect,603),603));awaitPresent();
  releasePresent();awaitPins(0);
  assert(renderer.fallbackCapacityBytes()==0&&budget.resident(podjs_memory::Scratch)==0);
  gatePresent();assert(renderer.handoff(pinned({999},604),604));awaitPresent();
  assert(renderer.fallbackCapacityBytes()==renderer.rasterBytes());
  releasePresent();renderer.setPaused(true);
  assert(renderer.fallbackCapacityBytes()==0&&budget.resident(podjs_memory::Scratch)==0);
}

static void budgetedRendererGrowsOnlyTheClipBufferOfTheAvailableSlot() {
  ANativeWindow window{};
  VulkanRenderer renderer(&window, 466, 466, 466, 466);
  assert(renderer.valid());
  const auto initial = renderer.memoryStats();
  assert(initial.stagingAllocatedBytes == 0);
  assert(initial.clipAllocatedBytes <= 2 * 64 * 32);
  assert(draw(renderer, clippedImage(1), 701));
  assert(draw(renderer, clippedImage(2), 702));
  const auto other = submissions.back();
  std::vector<uint32_t> manyClips;
  const auto oneClip = clippedImage(2);
  for (int i = 0; i < 257; ++i)
    manyClips.insert(manyClips.end(), oneClip.begin(), oneClip.end());
  assert(draw(renderer, manyClips, 703));
  assert(fences.at(other.fence).pending);
  verifyPending();
  const auto grown = renderer.memoryStats();
  assert(grown.clipAllocatedBytes >= (257 + 1) * 32);
  assert(grown.clipAllocatedBytes <= (512 + 64) * 32);
  assert(grown.stagingAllocatedBytes < renderer.rasterBytes());
}

static void budgetedRendererReleasesUnusedTexturesAndLargeStagingAfterFence() {
  ANativeWindow window{};
  VulkanRenderer renderer(&window, 466, 466, 466, 466);
  const std::vector<uint8_t> pixels(renderer.rasterBytes(), 64);
  assert(draw(renderer, image, 801));
  const auto textureFrame = submissions.back();
  assert(renderer.submitRgba(pixels.data(), pixels.size(), 802));
  const auto stagingFrame = submissions.back();
  const auto loaded = renderer.memoryStats();
  assert(loaded.liveTextures == 2);
  assert(loaded.stagingAllocatedBytes >= pixels.size());
  assert(draw(renderer, rect, 803));
  assert(waits.back() == textureFrame.fence);
  assert(fences.at(stagingFrame.fence).pending);
  assert(renderer.memoryStats().liveTextures == 1);
  assert(renderer.memoryStats().stagingAllocatedBytes >= pixels.size());
  verifyPending();
  assert(draw(renderer, rect, 804));
  assert(waits.back() == stagingFrame.fence);
  assert(renderer.memoryStats().stagingAllocatedBytes < pixels.size());
  verifyPending();
}

static void indexedGrayUsesOnlySupportedFormats() {
  for (bool supported : {false,true}) {
    allowGrayAlpha = supported;
    ANativeWindow window{};
    VulkanRenderer renderer(&window,466,466,466,466);
    const auto prior = grayViews;
    assert(draw(renderer,rect,881));
    graySource = true;
    ++textureRevision;
    assert(draw(renderer,image,882));
    assert(renderer.lastSubmitPerf().uploadBytes == (supported ? 2048u : 4096u));
    assert(grayViews == prior + (supported ? 1u : 0u));
    assert(renderer.memoryStats().liveTextureBytes == 4 + (supported ? 2048u : 4096u));
    assert(draw(renderer,image,883));
    assert(renderer.lastSubmitPerf().uploadBytes == 0);
    verifyPending();
    // Evict a same-size two-channel line just as a four-channel one enters.
    // The older view's swizzle and allocation cannot be carried over.
    auto next = image;
    for (unsigned i=0; i<20; ++i) {
      next[1] = 0x10200+i;
      assert(draw(renderer,next,884+i));
      assert(renderer.lastSubmitPerf().uploadBytes == (supported ? 2048u : 4096u));
      verifyPending();
    }
    const auto previousAllocations = imageAllocations;
    next[1] = 0x1cafe;
    assert(draw(renderer,next,904));
    assert(renderer.lastSubmitPerf().uploadBytes == 4096);
    if (supported) assert(imageAllocations == previousAllocations+1);
    verifyPending();
    graySource = false;
    ++textureRevision;
    assert(draw(renderer,image,905));
    assert(renderer.lastSubmitPerf().uploadBytes == 8);
    verifyPending();
    const auto beforeGlyphs=grayViews;
    assert(draw(renderer,glyph(0),906));
    assert(renderer.lastSubmitPerf().uploadBytes==(supported?512u:1024u));
    assert(grayViews==beforeGlyphs+(supported?1u:0u));
    verifyPending();
    assert(draw(renderer,glyph(0),907));
    assert(renderer.lastSubmitPerf().uploadBytes==0);
    verifyPending();
    renderer.trimMemory();
    const auto afterTrim=grayViews;
    assert(draw(renderer,glyph(0),908));
    assert(grayViews==afterTrim+(supported?1u:0u));
    verifyPending();
    // The preceding slot is still sampling this page. Promote the next
    // revision without replacing the sampled image or its descriptors.
    colorCell=true;
    assert(draw(renderer,glyph(1),909));
    colorCell=false;
    assert(renderer.lastSubmitPerf().uploadBytes==1024);
    assert(grayViews==afterTrim+(supported?1u:0u));
    const auto duringPromotion=renderer.memoryStats();
    assert(duringPromotion.retiredTextures==1);
    assert(duringPromotion.retiredTextureBytes==(supported?512u:1024u));
    verifyPending();
    assert(draw(renderer,glyph(0),910));
    assert(renderer.lastSubmitPerf().uploadBytes==0);
    assert(renderer.memoryStats().retiredTextures==0);
    verifyPending();
  }
}

static void boundedScrollingReusesOnlyLiveTextureRevisions() {
  ANativeWindow window{};
  VulkanRenderer renderer(&window, 466, 466, 466, 466);
  auto next = image;
  next[1] = 0x10008;
  assert(draw(renderer, image, 901));
  assert(draw(renderer, next, 902));
  assert(draw(renderer, next, 903)); // first texture's fence has retired
  assert(draw(renderer, image, 904));
  assert(renderer.lastSubmitPerf().uploadBytes == 0);
  verifyPending();

  // A replaced revision under the same handle must never hit the cache.
  assert(draw(renderer, next, 905));
  ++textureRevision;
  assert(draw(renderer, next, 906));
  assert(draw(renderer, image, 907));
  assert(renderer.lastSubmitPerf().uploadBytes == 8);
  verifyPending();

  // No idle-history reservation competes with another memory owner.
  auto &budget = podjs_memory::process;
  assert(draw(renderer, next, 908));
  budget.sample(budget.limit() - 1000000, budget.sampleStart());
  assert(draw(renderer, next, 909));
  assert(renderer.memoryStats().liveTextures == 2);
  budget.sample(45000000, budget.sampleStart());
  assert(draw(renderer, image, 910));
  assert(renderer.lastSubmitPerf().uploadBytes == 8);
  verifyPending();

  assert(draw(renderer, next, 912));
  droppedTexture = image[1];
  assert(draw(renderer, next, 913));
  assert(renderer.memoryStats().liveTextures == 2);
  droppedTexture = -1;
  const auto allocationsBeforeScroll = imageAllocations;
  for (unsigned i = 0; i < 80; ++i) {
    next[1] = 0x10010 + i;
    assert(draw(renderer, next, 914+i));
    assert(renderer.lastSubmitPerf().uploadBytes == 8);
    assert(renderer.memoryStats().liveTextures <= 1+2+12);
    verifyPending();
  }
  // Two submitted rows and at most twelve idle handles. New rows of the
  // same size reuse fenced allocations, but must upload the new pixels.
  assert(imageAllocations - allocationsBeforeScroll <= 14);
  for (unsigned i = 0; i < 64; ++i) assert(draw(renderer, next, 1000+i));
  assert(renderer.memoryStats().liveTextures == 2);
  renderer.trimMemory();
  assert(renderer.memoryStats().liveTextures == 0);
  assert(draw(renderer, glyph(0), 1101));
  assert(draw(renderer, next, 1102));
  assert(draw(renderer, next, 1103));
  assert(draw(renderer, glyph(0), 1104));
  assert(renderer.lastSubmitPerf().uploadBytes == 0);
  // A font change may retire the page while its previous slot is pending.
  ++liveFontEpoch;
  assert(draw(renderer, next, 1105));
  assert(draw(renderer, next, 1106));
  assert(renderer.memoryStats().liveTextures == 2);
  assert(draw(renderer, glyph(0), 1107));
  assert(renderer.lastSubmitPerf().uploadBytes > 0);
  verifyPending();
}

static void activeInputDefersWarmTransfers() {
  ANativeWindow window{};
  RenderThread renderer(&window,32,32,32,32);
  renderer.setWarmInput(true);
  renderer.warmTextures(pinned(image,70),{0x10007,1});
  gatePresent();
  assert(renderer.handoff(pinned(image,71),71));
  awaitPresent();
  assert(!renderer.poll(71).warmedChanged);
  releasePresent();
  renderer.setWarmInput(false);
  awaitPins(0);
  auto polled=renderer.poll(72);
  assert(polled.warmedChanged && polled.preparedTextures==std::vector<int32_t>{0x10007});
  renderer.warmTextures(pinned(image,73),{});
  awaitPins(0);
  polled=renderer.poll(73);
  assert(polled.warmedChanged && polled.preparedTextures.empty());
}
int main() {
  activeInputDefersWarmTransfers();
  emptyReplacedAndDetachedSnapshotsRecover();
  unchangedSnapshotAfterPauseIsPresented();
  twoPendingFramesKeepBuffersAndTexturesAlive();
  glyphRevisionsCpuFallbackAndSurfaceRecovery();
  errorsAfterAcquireConsumeSemaphoresBeforeFallback();
  textureBudgetIncludesAllInFlightVersions();
  aFailedDrainDisablesTheRendererWithoutWaitingAnUnsubmittedFence();
  overlappingRendererBootJoinsBeforeUseOrDestruction();
  boundedThreadHandoffAndLifecycle();
  capMax = 2; // The surface is permitted to clamp minImageCount + 1.
  twoPendingFramesKeepBuffersAndTexturesAlive();
  capMax = 0;
  budgetedSwapchain = true;
  cpuFallbackReservesBeforeAllocationAndReleasesOnPause();
  budgetedRendererGrowsOnlyTheClipBufferOfTheAvailableSlot();
  budgetedRendererReleasesUnusedTexturesAndLargeStagingAfterFence();
  indexedGrayUsesOnlySupportedFormats();
  boundedScrollingReusesOnlyLiveTextureRevisions();
  std::puts("vulkan_frame_pipeline_test: all synchronization scenarios passed "
            "(host mock)");
}

extern "C" int32_t pod_runtime_glyph_image(PodRuntime* r,uint32_t s,uint32_t g,PodGlyphImageView* out) {
  PodFontView font{};int result=pod_runtime_font(r,s,&font);if(result)return result;
  result=pod_runtime_glyph(r,s,g,&out->data);out->width=font.cell_width*font.raster_density;out->height=font.cell_height*font.raster_density;return result;
}
extern "C" int32_t pod_render_snapshot_glyph_image(PodRenderSnapshot* r,uint32_t s,uint32_t g,PodGlyphImageView* out) {
  PodFontView font{};int result=pod_render_snapshot_font(r,s,&font);if(result)return result;
  result=pod_render_snapshot_glyph(r,s,g,&out->data);out->width=font.cell_width*font.raster_density;out->height=font.cell_height*font.raster_density;return result;
}
