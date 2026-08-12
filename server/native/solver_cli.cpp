/* ------------------------------------------------------------------------------
*
* File: solver_cli.cpp
*
* Description: Command-line entry point used by the Terrain Editor's backend.
* Drives the vendored ZombieModeling solvers (CDiffusionSolver for the
* running cost, CTimeDependentHJBSolver for the value function) on
* externally-supplied CSV grids, then writes a time-strided binary dump of
* the value function (and optionally the running cost) plus a meta.json
* manifest into an output directory.
*
* This replicates CZombiePlanner's orchestration with one deliberate change:
* the number of time steps is ceil(T/dtCFL) + 1, so the dt the sub-solvers
* recompute as T/(Nt-1) satisfies the CFL bound dt <= h/(sqrt(2)*maxSpeed)
* instead of landing ~0.1% above it.
*
* Usage:
*   solver_cli <initial.csv> <boundary.csv> <speed.csv> <target.csv> <terrain.csv>
*              <n> <physMin> <physMax> <timeMin> <timeMax> <kappa>
*              <outDir> <maxStoredSlices> <writeCost:0|1>
*
* Exit codes: 0 ok, 1 usage/write error, 2 unreadable input CSV, 3 empty target.
*
* ==============================================================================
*/

/** ------ Libraries ---------------------------------------------------------*/
#include <algorithm>
#include <cmath>
#include <fstream>
#include <iostream>
#include <memory>
#include <string>
#include <vector>

/** ------ Vendored solver headers -------------------------------------------*/
#include "CDiffusionSolver.hpp"
#include "CTimeDependentHJBSolver.hpp"
#include "CCSVToArray.hpp"

using namespace std;
using namespace memory;

namespace {

void usage(const char* prog) {
  std::cerr << "Usage: " << prog
            << " <initial.csv> <boundary.csv> <speed.csv> <target.csv> <terrain.csv>"
               " <n> <physMin> <physMax> <timeMin> <timeMax> <kappa>"
               " <outDir> <maxStoredSlices> <writeCost:0|1>\n";
}

/* Append one n x n slice arr[k][.][.] to an open binary stream, row-major in
   i then j — the same element order ZombieModeling's writeToFile3D uses. */
bool writeSlice(std::ofstream& out, const array3D_t<double>& arr, int k, int n) {
  for (int i = 0; i < n; i++) {
    for (int j = 0; j < n; j++) {
      out.write(reinterpret_cast<const char*>(&arr[k][i][j]), sizeof(double));
    }
  }
  return out.good();
}

bool writeStrided(const std::string& path, const array3D_t<double>& arr,
                  const std::vector<int>& storedIndices, int n) {
  std::ofstream out(path, std::ios::binary);
  if (!out.is_open()) {
    std::cerr << "Cannot open " << path << " for writing\n";
    return false;
  }
  for (int k : storedIndices) {
    if (!writeSlice(out, arr, k, n)) {
      std::cerr << "Write failed for " << path << "\n";
      return false;
    }
  }
  return true;
}

} // namespace

int main(int argc, char* argv[]) {
  if (argc != 15) {
    usage(argv[0]);
    return 1;
  }

  const std::string initialPath  = argv[1];
  const std::string boundaryPath = argv[2];
  const std::string speedPath    = argv[3];
  const std::string targetPath   = argv[4];
  const std::string terrainPath  = argv[5];
  const int n              = std::stoi(argv[6]);
  const double physMin     = std::stod(argv[7]);
  const double physMax     = std::stod(argv[8]);
  const double timeMin     = std::stod(argv[9]);
  const double timeMax     = std::stod(argv[10]);
  const double kappa       = std::stod(argv[11]);
  const std::string outDir = argv[12];
  const int maxStoredSlices = std::stoi(argv[13]);
  const bool writeCost      = std::stoi(argv[14]) != 0;

  if (n < 2 || physMax <= physMin || timeMax <= timeMin || maxStoredSlices < 2) {
    std::cerr << "Invalid scalar parameters\n";
    return 1;
  }

  auto initial  = CCSVToArray(initialPath, n);
  auto boundary = CCSVToArray(boundaryPath, n);
  auto speed    = CCSVToArray(speedPath, n);
  auto targetD  = CCSVToArray(targetPath, n);
  auto terrain  = CCSVToArray(terrainPath, n);
  if (!initial || !boundary || !speed || !targetD || !terrain) {
    std::cerr << "Failed to read one or more input CSVs\n";
    return 2;
  }

  // Threshold the target CSV into the bool array the HJB solver expects
  auto target = make_shared<array2D_t<bool>>(allocateArray2D<bool>(n, n));
  int targetCells = 0;
  for (int i = 0; i < n; i++) {
    for (int j = 0; j < n; j++) {
      const bool inTarget = (*targetD)[i][j] > 0.5;
      (*target)[i][j] = inTarget;
      if (inTarget) targetCells++;
    }
  }
  if (targetCells == 0) {
    std::cerr << "Target set is empty (no CSV values > 0.5)\n";
    return 3;
  }

  // CFL-safe step count (see file header)
  const double h = (physMax - physMin) / (n - 1);
  const double maxSpeed =
      *std::max_element(speed->data(), speed->data() + speed->num_elements());
  if (maxSpeed <= 0) {
    std::cerr << "Speed grid must contain positive values\n";
    return 1;
  }
  const double dtCFL = h / std::sqrt(2.0) / maxSpeed;
  const int nt =
      static_cast<int>(std::ceil((timeMax - timeMin) / dtCFL)) + 1;
  const double dt = (timeMax - timeMin) / (nt - 1);

  CDiffusionSolver diffuser(initial, boundary, nt, timeMin, timeMax, n,
                            physMin, physMax, kappa);
  diffuser.solve();
  auto cost = diffuser.returnArray();
  std::cout << "PROGRESS diffusion_done" << std::endl;

  CTimeDependentHJBSolver hjb(cost, speed, target, terrain, nt, timeMin,
                              timeMax, n, physMin, physMax);
  hjb.solve();
  auto value = hjb.returnValueArray();
  const double largeNumber = hjb.getLargeNumber();
  const double maxRunningCost =
      *std::max_element(cost->data(), cost->data() + cost->num_elements());
  std::cout << "PROGRESS hjb_done" << std::endl;

  // Stored slice indices: 0, 1, stride, 2*stride, ..., always including nt-1.
  // Index 1 is always included so consumers can compare two *consecutive*
  // slices (the settled/rate test needs a true dt gap, not a strided one).
  const int stride = std::max(1, (nt + maxStoredSlices - 1) / maxStoredSlices);
  std::vector<int> storedIndices;
  storedIndices.push_back(0);
  if (nt > 1 && stride != 1) storedIndices.push_back(1);
  for (int k = stride; k < nt; k += stride) storedIndices.push_back(k);
  if (storedIndices.back() != nt - 1) storedIndices.push_back(nt - 1);

  if (!writeStrided(outDir + "/value.bin", *value, storedIndices, n)) return 1;
  if (writeCost &&
      !writeStrided(outDir + "/cost.bin", *cost, storedIndices, n)) return 1;

  {
    std::ofstream meta(outDir + "/meta.json");
    if (!meta.is_open()) {
      std::cerr << "Cannot open " << outDir << "/meta.json for writing\n";
      return 1;
    }
    meta.precision(17);
    meta << "{\n"
         << "  \"n\": " << n << ",\n"
         << "  \"h\": " << h << ",\n"
         << "  \"ntSolver\": " << nt << ",\n"
         << "  \"dtSolver\": " << dt << ",\n"
         << "  \"timeMin\": " << timeMin << ",\n"
         << "  \"timeMax\": " << timeMax << ",\n"
         << "  \"kappa\": " << kappa << ",\n"
         << "  \"maxSpeed\": " << maxSpeed << ",\n"
         << "  \"largeNumber\": " << largeNumber << ",\n"
         << "  \"maxRunningCost\": " << maxRunningCost << ",\n"
         << "  \"hasCost\": " << (writeCost ? "true" : "false") << ",\n";
    meta << "  \"storedIndices\": [";
    for (size_t m = 0; m < storedIndices.size(); m++) {
      meta << storedIndices[m] << (m + 1 < storedIndices.size() ? ", " : "");
    }
    meta << "],\n  \"storedTimes\": [";
    for (size_t m = 0; m < storedIndices.size(); m++) {
      meta << (timeMin + storedIndices[m] * dt)
           << (m + 1 < storedIndices.size() ? ", " : "");
    }
    meta << "]\n}\n";
    if (!meta.good()) {
      std::cerr << "Write failed for meta.json\n";
      return 1;
    }
  }

  std::cout << "PROGRESS write_done" << std::endl;
  return 0;
}
