/* ------------------------------------------------------------------------------
*
* File: CTimeDependentHJBSolver.hpp
*
* Author: Quang Doan
*   (based on code by Marissa Gee)
*
* Description: This is a class for solving the time dependent HJB Equation of a given value function.
* It assumes equal spacing in the horizontal and vertical directions.
* It allows for different start time, endtime and timestep size.
* The running cost is given through either an 3D array or a function.
* The target set is given through either an 2D array or a function.
* The speed is given through either an 2D array or a function.
* The solution to the value function is stored in the 3D fPrimary grid containing
information of the location and the time slice.
*
* ==============================================================================
*/

/** ------ Libraries ---------------------------------------------------------*/
#include <cmath>
#include <iostream>
#include <cassert>
#include <boost/timer/progress_display.hpp>


/** ------ Project-specific header files -------------------------------------*/
#include "CTimeDependentHJBSolver.hpp"
#include "WriteToFile.hpp"

/** ------ Namespaces --------------------------------------------------------*/
using namespace std;
using namespace memory;

/* Array-based constructor */
CTimeDependentHJBSolver::CTimeDependentHJBSolver(const std::shared_ptr<memory::array3D_t<double>> aRunningCost,
                                                 const std::shared_ptr<memory::array2D_t<double>> aSpeed,
                                                 const std::shared_ptr<memory::array2D_t<bool>> aTargetSet,
                                                 const std::shared_ptr<memory::array2D_t<double>> aTerrain,
                                                 const int aNt, const double aTimeMin, const double aTimeMax,
                                                 const int aNx, const double aPhysMin, const double aPhysMax)
                                                 : fNx(aNx), fNt(aNt), fMinTime(aTimeMin), fMaxTime(aTimeMax),
                                                 fMinX(aPhysMin), fMinY(aPhysMin),fMaxX(aPhysMax), fMaxY(aPhysMax){
  /** Initialize properties and allocate arrays. */
  const int nx = fNx;
  const int ny = fNx;
  const int nt = fNt;
  fH = (fMaxX - fMinX)/(fNx-1);
  fDeltaT = (fMaxTime - fMinTime)/(fNt-1);
  fRunningCost = aRunningCost;
  fSpeed = aSpeed;
  fTerrain = aTerrain;
  fTargetSet = aTargetSet;
  fPrimary = make_shared<array3D_t<double>>(allocateArray3D<double>(nt, nx, ny));
  fTerminal = make_shared<array2D_t<double>>(allocateArray2D<double>(nx, ny));

  /*Initialize the Value function at the final time step*/
  initialize();
}

/* Function-based constructor */
CTimeDependentHJBSolver::CTimeDependentHJBSolver(const std::function<double(double, double, double)> aRunningCost,
                                                 const std::function<double(double, double)> aSpeed,
                                                 const std::function<double(double, double)> aTargetSet,
                                                 const std::function<double(double, double)> aTerrain,
                                                 const int aNt, const double aTimeMin, const double aTimeMax,
                                                 const int aNx, const double aPhysMin, const double aPhysMax)
                                                 : fNx(aNx), fNt(aNt), fMinTime(aTimeMin), fMaxTime(aTimeMax),
                                                 fMinX(aPhysMin), fMinY(aPhysMin),fMaxX(aPhysMax), fMaxY(aPhysMax){
  /** Initialize properties and allocate arrays. */
  const int nx = fNx;
  const int ny = fNx;
  const int nt = fNt;
  fH = (fMaxX - fMinX)/(fNx-1);
  fDeltaT = (fMaxTime - fMinTime)/(fNt-1);
  fRunningCost = make_shared<array3D_t<double>>(allocateArray3D<double>(nt, nx, ny));
  fPrimary = make_shared<array3D_t<double>>(allocateArray3D<double>(nt, nx, ny));
  fTerminal = make_shared<array2D_t<double>>(allocateArray2D<double>(nx, ny));
  fSpeed = make_shared<array2D_t<double>>(allocateArray2D<double>(nx, ny));
  fTerrain = make_shared<array2D_t<double>>(allocateArray2D<double>(nx, ny));
  fTargetSet = make_shared<array2D_t<bool>>(allocateArray2D<bool>(nx, ny));
  
  // Assign array value based on the function
  for (int k = 0; k < nt; k++)
    for (int i = 0; i < nx; i++) {
        for (int j = 0; j < ny; j++) {
        
        double x = aPhysMin + (double)i / (nx-1) * (aPhysMax - aPhysMin);
        double y = aPhysMin + (double)j / (ny-1) * (aPhysMax - aPhysMin);
        double t = fMinTime + (double)k * fDeltaT;

        setSpeed(aSpeed(x,y), i, j);
        setTerrain(aTerrain(x,y), i, j);
        setTargetSet(aTargetSet(x,y), i, j);
        setRunningCost(aRunningCost(x,y,t), i, j, k);
        }
    }

  /*Initialize the Value function at the final time step*/
  initialize();
}
/* Hybrid constructor */
CTimeDependentHJBSolver::CTimeDependentHJBSolver(const std::shared_ptr<memory::array3D_t<double>> aRunningCost,
                                                 const std::function<double(double, double)> aSpeed,
                                                 const std::function<double(double, double)> aTargetSet,
                                                 const std::function<double(double, double)> aTerrain,
                                                 const int aNt, const double aTimeMin, const double aTimeMax,
                                                 const int aNx, const double aPhysMin, const double aPhysMax)
                                                 : fNx(aNx), fNt(aNt), fMinTime(aTimeMin), fMaxTime(aTimeMax),
                                                 fMinX(aPhysMin), fMinY(aPhysMin),fMaxX(aPhysMax), fMaxY(aPhysMax){
  /** Initialize properties and allocate arrays. */
  const int nx = fNx;
  const int ny = fNx;
  const int nt = fNt;
  fH = (fMaxX - fMinX)/(fNx-1);
  fDeltaT = (fMaxTime - fMinTime)/(fNt-1);
  fRunningCost = aRunningCost;
  fPrimary = make_shared<array3D_t<double>>(allocateArray3D<double>(nt, nx, ny));
  fTerminal = make_shared<array2D_t<double>>(allocateArray2D<double>(nx, ny));
  fSpeed = make_shared<array2D_t<double>>(allocateArray2D<double>(nx, ny));
  fTerrain = make_shared<array2D_t<double>>(allocateArray2D<double>(nx, ny));
  fTargetSet = make_shared<array2D_t<bool>>(allocateArray2D<bool>(nx, ny));
  
  // Assign array value based on the function
  for (int i = 0; i < nx; i++) {
    for (int j = 0; j < ny; j++) {
      
      double x = aPhysMin + (double)i / (nx-1) * (aPhysMax - aPhysMin);
      double y = aPhysMin + (double)j / (ny-1) * (aPhysMax - aPhysMin);

      setSpeed(aSpeed(x,y), i, j);
      setTerrain(aTerrain(x,y), i, j);
      setTargetSet(aTargetSet(x,y), i, j);
    }
  }

  /*Initialize the Value function at the final time step*/
  initialize();
}

/* Hybrid constructor v2 */
CTimeDependentHJBSolver::CTimeDependentHJBSolver(const std::function<double(double, double, double)> aRunningCost,
                                                 const std::shared_ptr<memory::array2D_t<double>> aSpeed,
                                                 const std::function<double(double, double)> aTargetSet,
                                                 const std::shared_ptr<memory::array2D_t<double>> aTerrain,
                                                 const int aNt, const double aTimeMin, const double aTimeMax,
                                                 const int aNx, const double aPhysMin, const double aPhysMax)
                                                 : fNx(aNx), fNt(aNt), fMinTime(aTimeMin), fMaxTime(aTimeMax),
                                                 fMinX(aPhysMin), fMinY(aPhysMin),fMaxX(aPhysMax), fMaxY(aPhysMax){
  /** Initialize properties and allocate arrays. */
  const int nx = fNx;
  const int ny = fNx;
  const int nt = fNt;
  fH = (fMaxX - fMinX)/(fNx-1);
  fDeltaT = (fMaxTime - fMinTime)/(fNt-1);
  fRunningCost = make_shared<array3D_t<double>>(allocateArray3D<double>(nt, nx, ny));
  fPrimary = make_shared<array3D_t<double>>(allocateArray3D<double>(nt, nx, ny));
  fTerminal = make_shared<array2D_t<double>>(allocateArray2D<double>(nx, ny));
  fSpeed = aSpeed;
  fTerrain = aTerrain;
  fTargetSet = make_shared<array2D_t<bool>>(allocateArray2D<bool>(nx, ny));
  
  // Assign array value based on the function
  for (int k = 0; k < nt; k++)
    for (int i = 0; i < nx; i++) {
        for (int j = 0; j < ny; j++) {
        
        double x = aPhysMin + (double)i / (nx-1) * (aPhysMax - aPhysMin);
        double y = aPhysMin + (double)j / (ny-1) * (aPhysMax - aPhysMin);
        double t = fMinTime + (double)k * fDeltaT;

        setTargetSet(aTargetSet(x,y), i, j);
        setRunningCost(aRunningCost(x,y,t), i, j, k);
        }
    }

  /*Initialize the Value function at the final time step*/
  initialize();
}

//Solve the HJB Equation
void CTimeDependentHJBSolver::solve(){
    const int nx = fNx;
    const int ny = fNx;
    const int nt = fNt;
    fH = (fMaxX - fMinX)/(fNx-1);
    fDeltaT = (fMaxTime - fMinTime)/(fNt-1);

    boost::timer::progress_display show_progress(nt-1);
    for (int k = nt - 1; k > 0; k--){
        for (int i = 0; i < nx; i++){
            for (int j = 0; j < ny; j++){
                if (getTargetSet(i, j)){
                    setPrimary(0, i, j, k-1);
                } else {
                    double norm = normGradient(i, j, k);
                    double speed = getSpeed(i, j);
                    double exposure = getTerrain(i, j);
                    double cost = exposure * getRunningCost(i, j, k);
                    double value = getPrimary(i, j, k) + fDeltaT * cost - fDeltaT * speed * norm;
                    setPrimary(value, i, j, k-1);
                }
            }
        }
    ++show_progress;
    }
}

//Initialize the value function at the final time step 
void CTimeDependentHJBSolver::initialize(){
    const int nx = fNx;
    const int ny = fNx;
    const int nt = fNt;
    /* Dynamic stand-in for +infinity: no trajectory can accumulate more than
       max(runningCost) * the time span, so this is above every achievable
       value while staying as small as possible. Keeping it small matters --
       the width of the numerical transition layer, where computed values are
       a convex combination of the true value and this constant, scales with
       log(fLargeNumber). */
    fLargeNumber = *std::max_element(fRunningCost->data(), fRunningCost->data() + fRunningCost->num_elements())
    *(fMaxTime - fMinTime);
    for (int i = 0; i < nx; i++) {
        for (int j = 0; j < ny; j++) {
            if (!getTargetSet(i, j)){
                setPrimary(fLargeNumber, i, j, nt - 1);
            } else{
                setPrimary(0, i, j, nt - 1);
            }
        }
    }
}

// Find horizontal neighbour that maximizes the approximation of the horizontal gradient
double CTimeDependentHJBSolver::upwindDifferenceX(int aI, int aJ, int aK){
    const int nx = fNx;
    const int ny = fNx;
    const int nt = fNt;
    double left;
    double right;

    if (aI > 0) {
        left = (getPrimary(aI, aJ, aK) - getPrimary(aI-1, aJ, aK)) / fH ;
    } else {
        left = 0;
    }

    if (aI < nx - 1) {
        right = (getPrimary(aI, aJ, aK) - getPrimary(aI + 1, aJ, aK)) / fH;
    } else {
        right = 0;
    }

    return std::max({left, right, 0.0});
}

// Find horizontal neighbour that maximizes the approximation of the vertical gradient
double CTimeDependentHJBSolver::upwindDifferenceY(int aI, int aJ, int aK){
    const int nx = fNx;
    const int ny = fNx;
    const int nt = fNt;
    double up;
    double down;

    if (aJ > 0) {
        down = (getPrimary(aI, aJ, aK) - getPrimary(aI, aJ-1, aK)) / fH ;
    } else {
        down = 0;
    }

    if (aJ < ny - 1) {
        up = (getPrimary(aI, aJ, aK) - getPrimary(aI, aJ+1, aK)) / fH ;
    } else {
        up = 0;
    }

    return std::max({up, down, 0.0});
}

// Compute the norm of the gradient
double CTimeDependentHJBSolver::normGradient(int aI, int aJ, int aK){
    double horizontal = std::pow(upwindDifferenceX(aI, aJ, aK), 2);
    double vertical = std::pow(upwindDifferenceY(aI, aJ, aK), 2);

    return std::sqrt(horizontal + vertical);
}

//Write to file
void CTimeDependentHJBSolver::writeToFile(const std::string aFilename) {
  /** Grid sizes */
  std::vector<int> grid_sizes = {fNx};
  io::writeVectorToFile<int>(aFilename + "_GridSizes", grid_sizes);
  std::vector<double> step_sizes = {fH};
  io::writeVectorToFile<double>(aFilename + "_StepSizes", step_sizes);
  std::vector<int> time_steps = {fNt};
  io::writeVectorToFile<int>(aFilename + "_TimeSteps", time_steps);
  std::vector<double> time_sizes = {fDeltaT};
  io::writeVectorToFile<double>(aFilename + "_TimeSizes", time_sizes);

  io::writeToFile2D<double>(aFilename + "_Speed", (*fSpeed));
  io::writeToFile3D<double>(aFilename + "_RunningCost", (*fRunningCost));
  io::writeToFile2D<bool>(aFilename + "_TargetSet", (*fTargetSet));
  io::writeToFile3D<double>(aFilename + "_Value", (*fPrimary));
}

